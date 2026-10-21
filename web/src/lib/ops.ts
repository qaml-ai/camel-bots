import type { OpsActiveDay, OpsBlocker, OpsBlockerDay, OpsBlockers, OpsBot, OpsBotCohort, OpsBotInsight, OpsCohort, OpsDay, OpsFailingBot, OpsHour, OpsRange, OpsReport, OpsServer, OpsSignup, OpsSpend, OpsSpendDay, OpsTriage, OpsTriageIssue, OpsUser } from "@/api";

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
export function takeaway(k: Kpis, withTokens = true): string {
  const tokens = withTokens && tokensLine(k) ? ` ${tokensLine(k)}` : "";
  return `${count(k.signups)} outside people have signed up; ${count(k.published)} published a bot and ${count(k.activeBots)} of their bots were used ${count(k.events)} times this week.${tokens}`;
}
/** "2 of 4 own Discord apps need a new token." (null when none does): the header's link to whose. */
export const tokensLine = (k: Kpis) => (k.needsToken ? `${count(k.needsToken)} of ${count(k.ownApps)} own Discord apps need a new token.` : null);

/** An own Discord app's status (discord_apps.status), in plain words, and its tone: a fix needed is red. */
const APP_STATUSES: Record<string, { label: string; tone: "ok" | "bad" | undefined }> = {
  ready: { label: "Working", tone: "ok" },
  needs_token: { label: "Needs a new token", tone: "bad" },
  disabled: { label: "Turned off", tone: "bad" },
  deleted: { label: "Deleted in Discord", tone: undefined },
};
export const appStatus = (status: string) => APP_STATUSES[status] ?? { label: status.replaceAll("_", " "), tone: undefined };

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
/** A bar's used events: every group's, quiet use included (once: it is a group of its own). */
export const usedIn = (bar: ActivityBar) => ACTIVITY_GROUPS.reduce((total, group) => total + bar.used[group.key], 0);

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
  /** The sources folded into "other", most sign-ups first (none when nothing folds). */
  folded: string[];
  /** counts[day][source], for each of `sources` and each folded source. */
  counts: Array<Record<string, number>>;
  total: number;
}

/** Sources that always keep their own series and row when they have sign-ups: the MCP clients people sign up from. */
export const OWN_SOURCES = ["chatgpt", "codex"];

/**
 * Which of the sources ranked (most sign-ups first) keep their own series: all of them up to `most`; past it, the
 * first `most` - 1, OWN_SOURCES always among them (in their rank), and the rest fold into "other".
 */
function keptSources(ranked: string[], most: number): { kept: string[]; sources: string[] } {
  if (ranked.length <= most) return { kept: ranked, sources: ranked };
  const own = ranked.filter((source) => OWN_SOURCES.includes(source));
  const room = Math.max(0, most - 1 - own.length);
  const chosen = new Set([...own, ...ranked.filter((source) => !OWN_SOURCES.includes(source)).slice(0, room)]);
  const kept = ranked.filter((source) => chosen.has(source));
  return { kept, sources: [...kept, "other"] };
}

/** Outside sign-ups per UTC day over the last `days` (today last), by source; ChatGPT and Codex always their own. */
export function signupsByDay(rows: OpsSignup[], days: number, now = Date.now(), most = 6): SignupDays {
  const totals = new Map<string, number>();
  for (const row of rows) totals.set(row.source, (totals.get(row.source) ?? 0) + row.count);
  const ranked = [...totals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([source]) => source);
  const { kept, sources } = keptSources(ranked, most);
  const folded = ranked.filter((source) => !kept.includes(source));
  const today = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  const list = Array.from({ length: days }, (_, index) => new Date(today - (days - 1 - index) * DAY).toISOString().slice(0, 10));
  const at = new Map(list.map((day, index) => [day, index]));
  const counts = list.map(() => Object.fromEntries([...sources, ...folded].map((source) => [source, 0])) as Record<string, number>);
  let total = 0;
  for (const row of rows) {
    const index = at.get(row.day);
    if (index === undefined) continue;
    counts[index][row.source] += row.count;
    if (!kept.includes(row.source)) counts[index].other += row.count;
    total += row.count;
  }
  return { days: list, sources, folded, counts, total };
}

/**
 * A source's sign-ups with what their Discord servers said when they signed up: `known`, those read (the rest weren't:
 * Discord didn't answer, made in camelBot's DMs, or before it was recorded), and of them `manages` (owner or admin of
 * a server) and `shares` (in a server with someone else's camel bot).
 */
export interface SignupServers {
  source: string;
  signups: number;
  known: number;
  manages: number;
  shares: number;
  /** On "other", the sources folded into it, most sign-ups first. */
  parts?: SignupServers[];
}

/**
 * Outside sign-ups by source (most first; past `most`, the rest fold into "other", which lists them), each with what
 * their servers said.
 * A row from a server before that was recorded has no counts: all unknown.
 */
export function signupServers(rows: OpsSignup[], most = 6): SignupServers[] {
  const by = new Map<string, SignupServers>();
  for (const row of rows) {
    const entry = by.get(row.source) ?? { source: row.source, signups: 0, known: 0, manages: 0, shares: 0 };
    entry.signups += row.count;
    entry.known += row.count - (row.unknown ?? row.count);
    entry.manages += row.manages_a_server ?? 0;
    entry.shares += row.shares_a_server ?? 0;
    by.set(row.source, entry);
  }
  const ranked = [...by.values()].sort((a, b) => b.signups - a.signups || a.source.localeCompare(b.source));
  const { kept } = keptSources(ranked.map((entry) => entry.source), most);
  if (kept.length === ranked.length) return ranked;
  const parts = ranked.filter((entry) => !kept.includes(entry.source));
  const other = { source: "other", signups: 0, known: 0, manages: 0, shares: 0, parts };
  for (const entry of parts) {
    other.signups += entry.signups;
    other.known += entry.known;
    other.manages += entry.manages;
    other.shares += entry.shares;
  }
  return [...ranked.filter((entry) => kept.includes(entry.source)), other];
}

/**
 * A source's sign-ups by where they signed in from and the language of their Discord app (signups_daily's countries
 * and locales): code to how many, and how many have none recorded (before it was recorded, or made in Discord and
 * never signed in on the website).
 */
export interface SignupOrigins {
  source: string;
  signups: number;
  countries: Record<string, number>;
  noCountry: number;
  locales: Record<string, number>;
  noLocale: number;
  /** On "other", the sources folded into it, most sign-ups first. */
  parts?: SignupOrigins[];
}

const emptyOrigins = (source: string): SignupOrigins => ({ source, signups: 0, countries: {}, noCountry: 0, locales: {}, noLocale: 0 });
const addCounts = (into: Record<string, number>, from: Record<string, number>) => {
  for (const [key, value] of Object.entries(from)) into[key] = (into[key] ?? 0) + value;
};
const addOrigins = (into: SignupOrigins, from: SignupOrigins) => {
  into.signups += from.signups;
  into.noCountry += from.noCountry;
  into.noLocale += from.noLocale;
  addCounts(into.countries, from.countries);
  addCounts(into.locales, from.locales);
};

/**
 * Outside sign-ups by source, as signupServers folds them (past `most`, "other" lists the rest), each with its countries
 * and languages; `all`, every source together; `recorded`, whether any sign-up has either. A row from a server before
 * these were recorded has neither: all not recorded.
 */
export function signupOrigins(rows: OpsSignup[], most = 6): { rows: SignupOrigins[]; all: SignupOrigins; recorded: boolean } {
  const by = new Map<string, SignupOrigins>();
  for (const row of rows) {
    const entry = by.get(row.source) ?? emptyOrigins(row.source);
    addOrigins(entry, {
      source: row.source, signups: row.count, countries: row.countries ?? {}, noCountry: row.country_unknown ?? row.count, locales: row.locales ?? {},
      noLocale: row.locale_unknown ?? row.count,
    });
    by.set(row.source, entry);
  }
  const ranked = [...by.values()].sort((a, b) => b.signups - a.signups || a.source.localeCompare(b.source));
  const all = emptyOrigins("all");
  for (const entry of ranked) addOrigins(all, entry);
  const recorded = all.noCountry < all.signups || all.noLocale < all.signups;
  const { kept } = keptSources(ranked.map((entry) => entry.source), most);
  if (kept.length === ranked.length) return { rows: ranked, all, recorded };
  const parts = ranked.filter((entry) => !kept.includes(entry.source));
  const other: SignupOrigins = { ...emptyOrigins("other"), parts };
  for (const entry of parts) addOrigins(other, entry);
  return { rows: [...ranked.filter((entry) => kept.includes(entry.source)), other], all, recorded };
}

/** The `most` biggest of code-to-count (biggest first, then by code), and how many the rest add up to. */
export function topCounts(counts: Record<string, number>, most = 3): { top: Array<{ key: string; count: number }>; rest: number } {
  const ranked = Object.entries(counts)
    .filter(([, value]) => value > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key, value]) => ({ key, count: value }));
  return { top: ranked.slice(0, most), rest: total(ranked.slice(most), (entry) => entry.count) };
}

/** One source's sign-ups by country (signupCountries), for the map. */
export interface SignupCountries {
  /** "all" or the source shown. */
  source: string;
  /** The sources to pick from, as signupOrigins ranks and folds them: most sign-ups first, "other" last. */
  sources: string[];
  /** Country code to how many, most first (then by name), none at 0. */
  countries: Array<{ code: string; count: number }>;
  /** How many have a country: the countries added up. */
  recorded: number;
  /** How many have none recorded. */
  unknown: number;
  signups: number;
}

/**
 * The countries the sign-ups from `source` signed in from, most first ("all": every source; "other": the ones
 * signupOrigins folds into it), and how many have none recorded. A source not among them (none in these days) shows all.
 */
export function signupCountries(rows: OpsSignup[], source = "all", most = 6): SignupCountries {
  const origins = signupOrigins(rows, most);
  const picked = (source !== "all" && origins.rows.find((row) => row.source === source)) || origins.all;
  const countries = topCounts(picked.countries, Infinity)
    .top.map((entry) => ({ code: entry.key, count: entry.count }))
    .sort((a, b) => b.count - a.count || countryName(a.code).localeCompare(countryName(b.code)));
  return {
    source: picked.source, sources: origins.rows.map((row) => row.source), countries, recorded: total(countries, (entry) => entry.count), unknown: picked.noCountry,
    signups: picked.signups,
  };
}

/** 1, 2, 3 or 5 times a power of ten, whichever is nearest `value` on a log scale. */
function roundNice(value: number): number {
  const power = 10 ** Math.floor(Math.log10(value));
  return [1, 2, 3, 5, 10].map((factor) => factor * power).reduce((best, next) => (Math.abs(Math.log(next / value)) < Math.abs(Math.log(best / value)) ? next : best));
}

/**
 * A map's shades for counts from 1 to `max`: each one's least count, 1 first, up to `most` of them, evenly spaced on a
 * log scale and rounded (1, 2, 3, 5, 10, 20…). Counts are skewed (a few countries have most sign-ups), so a country with
 * 1 or 2 still gets a shade of its own.
 */
export function countSteps(max: number, most = 5): number[] {
  if (max < 1) return [];
  const steps = [1];
  for (let index = 1; index < most; index++) {
    const step = roundNice(max ** (index / most));
    if (step > steps.at(-1)! && step <= max) steps.push(step);
  }
  return steps;
}

/** Which of countSteps' shades `value` takes: the last step at or under it (-1 for none). */
export const stepOf = (steps: number[], value: number) => steps.findLastIndex((step) => value >= step);

/** Each shade's counts in words: "1", "2–4", "5–19", the last up to `max` ("20–48"). */
export const stepLabels = (steps: number[], max: number) =>
  steps.map((step, index) => {
    const last = index === steps.length - 1 ? max : steps[index + 1] - 1;
    return last > step ? `${count(step)}–${count(last)}` : count(step);
  });

const displayNames = (type: "region" | "language") => {
  try {
    return new Intl.DisplayNames(["en"], { type });
  } catch {
    return null;
  }
};
const regionNames = displayNames("region");
const localeNames = displayNames("language");
/** "BR" → "Brazil"; the code itself when the browser doesn't know it. */
export function countryName(code: string): string {
  try {
    return regionNames?.of(code) ?? code;
  } catch {
    return code;
  }
}
/** A Discord locale in words, its region kept: "pt-BR" → "Brazilian Portuguese", "es-419" → "Latin American Spanish", "fr" → "French". */
export function localeName(locale: string): string {
  try {
    return localeNames?.of(locale) ?? locale;
  } catch {
    return locale;
  }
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
const TEXT_KEYS = ["name", "owner", "ref", "runs_on", "own_apps", "apps", "came_from", "kind", "tags", "summary", "language", "app_list", "happened", "problem", "title", "state", "class", "next"];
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
  rows.filter((row) => (team || !row.team) && (!query.trim() || has(`${row.name} ${row.own_apps} ${row.ref ?? ""} ${cameFrom(sourceOf(row))}`, query)));
/** By name, owner or what it runs on; the team's only when asked. */
export const filterBots = (rows: OpsBot[], query: string, team: boolean) =>
  rows.filter((row) => (team || !row.team) && (!query.trim() || has(`${row.name ?? ""} ${row.owner ?? ""} ${row.runs_on}`, query)));

/** The minutes past the hour at `at` in `timeZone` (the viewer's when not given): 30 in India, 45 in Nepal. */
const minuteOf = (at: number, timeZone?: string) => Number(new Intl.DateTimeFormat("en-US", { minute: "numeric", timeZone }).format(at));
/** An hour bar's title in the viewer's time: "Oct 12, 3 PM", or "Oct 12, 6:30 AM" where hours start on the half hour. */
export const hourLabel = (at: number, timeZone?: string) =>
  new Date(at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", ...(minuteOf(at, timeZone) ? { minute: "2-digit" } : {}), timeZone });
/** An hour bar's tick: "3 PM", or "6:30 AM". */
export const hourTick = (at: number, timeZone?: string) =>
  new Date(at).toLocaleTimeString("en-US", { hour: "numeric", ...(minuteOf(at, timeZone) ? { minute: "2-digit" } : {}), timeZone });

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

// --- The tabs' rollups (Growth, Usage, Health) ---

const total = <T>(rows: T[], value: (row: T) => number) => rows.reduce((sum, row) => sum + value(row), 0);

/**
 * A sign-up source in plain words, as SIGNUP_SOURCE_SQL gives it: "chatgpt" ChatGPT, "mcp" another MCP app,
 * "camel-create" an account /camel create made in Discord, "discord-dm" one a DM to camelBot made, a link's ref as is.
 * The sales site's tags name where on camelai.com the link sits (camelai-salessite, app/lib/camel-bots.ts
 * CAMEL_BOTS_REFS): "discord-page" is /discord, "bot-page" /bot, "nav" and "nav-login" the menu at the top of every page.
 * "app-directory" is the link on camelBot's listing in Discord's App Directory.
 */
const SOURCE_LABELS: Record<string, string> = {
  "discord-page": "Discord page", "camel-create": "/camel create", "discord-dm": "DM to camelBot", direct: "Direct", chatgpt: "ChatGPT", codex: "Codex", mcp: "Other MCP app",
  "bot-page": "camelBot page", home: "Home page", nav: "Top menu", footer: "Footer", pricing: "Pricing page", blog: "Blog",
  "nav-login": "Top menu's Log in", "footer-login": "Footer's Log in", "login-page": "Log-in page", "app-directory": "Discord App Directory",
};
/** Where a person came from, in plain words: their source (or, from an older API, their sign-up link's ref). */
export const cameFrom = (source: string | null | undefined) => (!source ? "Direct" : SOURCE_LABELS[source] ?? source);
/** A user's source: the derived one, or from an API before it, their ref (else direct). */
export const sourceOf = (user: Pick<OpsUser, "ref" | "source">) => user.source ?? (user.ref || "direct");

/**
 * A figure over `daily`'s last 7 full UTC days (today, still going, is left out, so an early hour never reads as a
 * drop) against the 7 before: added up, or a day on average (people or bots a day can't be added up across days).
 * `before` is null without 15 days. With `tracked`, days holding untracked events (from before what bots did was
 * recorded) count only commands and buttons as used, so the two weeks aren't `comparable`.
 */
export interface WeekChange {
  now: number;
  before: number | null;
  comparable: boolean;
}
export function weekChange(days: OpsDay[], value: (day: OpsDay) => number, how: "sum" | "average" = "sum", tracked = false): WeekChange {
  const figure = (rows: OpsDay[]) => total(rows, value) / (how === "average" ? Math.max(1, rows.length) : 1);
  const before = days.length >= 15 ? figure(days.slice(-15, -8)) : null;
  return { now: figure(days.slice(-8, -1)), before, comparable: !tracked || !days.slice(-15, -1).some((day) => (day.untracked_events ?? 0) > 0) };
}

export interface GrowthTile {
  key: "signups" | "built" | "published" | "builders" | "botsUsed" | "reached";
  label: string;
  /** The tile's figure; null when the rows don't say (an API from before them). */
  value: number | null;
  /** This week against the one before, from `daily` (null without it), and what it counts. */
  change: WeekChange | null;
  how: "sum" | "average";
  noun: string;
  definition: string;
}

/** The Growth tab's six figures, outside users only, each with its week from `daily`. */
export function growthTiles(users: OpsUser[], bots: OpsBot[], days: OpsDay[] | undefined): GrowthTile[] {
  const people = outside(users), theirs = outside(bots);
  const week = (value: (day: OpsDay) => number, how: "sum" | "average" = "sum", tracked = false) => (days?.length ? weekChange(days, value, how, tracked) : null);
  const builders = people.some((user) => user.builder_messages_7d !== undefined) ? people.filter((user) => (user.builder_messages_7d ?? 0) > 0).length : null;
  return [
    {
      key: "signups", label: "Sign-ups", value: people.length, change: week((day) => day.signups), how: "sum", noun: "new",
      definition: "Outside people who signed up, ever. Below: new ones in the last 7 full UTC days (today, still going, isn't counted) against the 7 days before.",
    },
    {
      key: "built", label: "Built a bot", value: people.filter((user) => user.bots > 0).length, change: week((day) => day.bots_created), how: "sum", noun: "bots made",
      definition: "Outside people with at least one bot, drafts included. Below: bots made in the last 7 days against the 7 days before.",
    },
    {
      key: "published", label: "Published a bot", value: people.filter((user) => user.live_bots > 0).length, change: week((day) => day.bots_first_live), how: "sum",
      noun: "bots live for the first time", definition: "Outside people with a live bot. Below: bots published for the first time in the last 7 days against the 7 days before.",
    },
    {
      key: "builders", label: "Active builders, 7 days", value: builders, change: week((day) => day.builders_active, "average"), how: "average", noun: "a day",
      definition: "Outside people who messaged camel-builder in the last 7 days. Below: how many did each day, on average, against the 7 days before.",
    },
    {
      key: "botsUsed", label: "Bots used, 7 days", value: theirs.filter((bot) => bot.events_7d > 0).length, change: week((day) => day.bots_active, "average", true), how: "average",
      noun: "a day", definition: "Outside bots used at least once in the last 7 days: a command or button, or something they did with a message, schedule or join, quietly too. Below: bots used each day, on average.",
    },
    {
      key: "reached", label: "People reached, 7 days (added up)", value: total(people, (user) => user.people_reached_7d), change: week((day) => day.people_reached ?? 0, "average", true),
      how: "average", noun: "a day", definition: "Different Discord users who saw each builder's bots do something in the last 7 days (quiet work reaches nobody), added up across builders: someone two builders' bots reached counts twice. Below: different people reached each day, on average.",
    },
  ];
}

/** A figure from `daily` over its last `range` days (today the last). */
export function dailySeries(days: OpsDay[], range: number, value: (day: OpsDay) => number): { days: string[]; values: number[]; total: number } {
  const shown = days.slice(-range);
  const values = shown.map(value);
  return { days: shown.map((day) => day.day), values, total: total(values, (entry) => entry) };
}

/** The latest day whose events include untracked ones (up to it, only commands and buttons count as used); null: none. */
export const lastUntrackedDay = (days: OpsDay[]) => [...days].reverse().find((day) => (day.untracked_events ?? 0) > 0)?.day ?? null;

/**
 * How long outside people took from signing up to their first live bot (users' first_live_at): the median, and how many
 * published. `known` is false when the rows don't say (an API from before first_live_at).
 */
export function firstLive(users: OpsUser[], source?: string): { median: number | null; people: number; known: boolean } {
  const people = outside(users).filter((user) => source === undefined || sourceOf(user) === source);
  const waits = people
    .filter((user) => user.first_live_at && user.joined)
    .map((user) => Math.max(0, Date.parse(user.first_live_at!) - Date.parse(user.joined!)))
    .sort((a, b) => a - b);
  return { median: median(waits), people: waits.length, known: users.some((user) => user.first_live_at !== undefined) };
}

/** The middle of sorted `values` (two middles: their mean); null with none. */
const median = (values: number[]) => {
  const middle = values.length >> 1;
  return !values.length ? null : values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
};

/**
 * One source's outside sign-ups of a window: how many, their share of all, how many got a bot live (first_live_at:
 * ever, a deleted bot's gone with it) and the median time to it, and how many were active on more than one UTC day
 * (active_days_30d, which covers a 30-day window's whole life since sign-up).
 */
export interface SourceStats {
  source: string;
  signups: number;
  share: number;
  live: number;
  medianToLive: number | null;
  multiDay: number;
  /** On "other", the sources folded into it, most sign-ups first. */
  parts?: SourceStats[];
}

/**
 * Outside sign-ups of the last `days` (by when they joined) by source, most first, ChatGPT and Codex always their own,
 * the rest past `most` folded into "other" (which lists them); and `all`, every source together. `known` is false on an API from before
 * the derived source (the rows then say only the link's ref).
 */
export function sourceStats(users: OpsUser[], days: number, now = Date.now(), most = 6): { rows: SourceStats[]; all: SourceStats; known: boolean } {
  const since = now - days * DAY;
  const people = outside(users).filter((user) => user.joined && Date.parse(user.joined) > since);
  const stats = (source: string, group: OpsUser[]): SourceStats => {
    const waits = group
      .filter((user) => user.first_live_at)
      .map((user) => Math.max(0, Date.parse(user.first_live_at!) - Date.parse(user.joined!)))
      .sort((a, b) => a - b);
    return {
      source, signups: group.length, share: people.length ? group.length / people.length : 0, live: waits.length, medianToLive: median(waits),
      multiDay: group.filter((user) => (user.active_days_30d ?? 0) > 1).length,
    };
  };
  const by = new Map<string, OpsUser[]>();
  for (const user of people) by.set(sourceOf(user), [...(by.get(sourceOf(user)) ?? []), user]);
  const ranked = [...by].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])).map(([source]) => source);
  const { kept, sources } = keptSources(ranked, most);
  const rows = sources.map((source) =>
    source === "other"
      ? { ...stats(source, people.filter((user) => !kept.includes(sourceOf(user)))), parts: ranked.filter((entry) => !kept.includes(entry)).map((entry) => stats(entry, by.get(entry)!)) }
      : stats(source, by.get(source)!));
  return { rows, all: stats("all", people), known: users.some((user) => user.source !== undefined) };
}

/** A span in plain units: "34 min", "5.2 hours", "3 days". */
export function duration(ms: number): { value: string; unit: string } {
  const minutes = ms / 60_000;
  if (minutes < 59.5) return { value: String(Math.max(1, Math.round(minutes))), unit: "min" };
  const hours = minutes / 60;
  const short = (value: number) => (value < 10 ? String(Math.round(value * 10) / 10) : String(Math.round(value)));
  if (hours < 48) return { value: short(hours), unit: short(hours) === "1" ? "hour" : "hours" };
  return { value: short(hours / 24), unit: "days" };
}

export interface CohortCell {
  week: number;
  active: number;
  reached: number;
  /** active of reached. */
  share: number;
  /** The week is over for everyone in the group. */
  complete: boolean;
  /**
   * Some of the week came before active days were recorded (ACTIVE_DAYS_FROM): only some visits are known from then (the
   * sign-ins still on record, last-seen days, camel-builder messages rebuilt from its history), so `share` is at least
   * this, not exactly it.
   */
  minimum: boolean;
}
export interface CohortRow {
  /** The sign-up week's Monday, YYYY-MM-DD (UTC). */
  cohort: string;
  size: number;
  /** One per week of the grid's `weeks`; null where nobody has reached it yet. */
  cells: Array<CohortCell | null>;
}

/**
 * When user_days began recording every day someone signed in or messaged camel-builder (migrations/060, released
 * 2026-10-12, UTC). Days before it hold only what could be rebuilt: some visits, so fewer than there were.
 */
export const ACTIVE_DAYS_FROM = "2026-10-12";
const DAY_MS = 86_400_000;

/**
 * The retention grid: sign-up weeks oldest first, by weeks since sign-up from `from` (1: the week after their first). A
 * cell whose week may have begun before `trackedFrom` (its group's Monday plus 7 days a week since) is a minimum.
 */
export function cohortGrid(rows: OpsCohort[], from = 1, trackedFrom = ACTIVE_DAYS_FROM): { weeks: number[]; cohorts: CohortRow[] } {
  const tracked = Date.parse(`${trackedFrom}T00:00:00Z`);
  return grid(rows, from, (row) => Date.parse(`${row.cohort}T00:00:00Z`) + row.week * 7 * DAY_MS < tracked);
}

/**
 * The bots' retention grid (`bot_cohorts`): go-live weeks oldest first, by weeks since going live from week 0 (each bot's
 * own first 7 days, which isn't every bot by definition: one can go live and never be used). Which cells are minimums
 * the server says (`minimum`: some of their days came before what bots did was recorded).
 */
export const botCohortGrid = (rows: OpsBotCohort[]) => grid(rows, 0, (row) => row.minimum);

function grid<T extends OpsCohort>(rows: T[], from: number, minimum: (row: T) => boolean): { weeks: number[]; cohorts: CohortRow[] } {
  const last = Math.max(from - 1, ...rows.map((row) => row.week));
  const weeks = Array.from({ length: last - from + 1 }, (_, index) => from + index);
  const by = new Map<string, CohortRow>();
  for (const row of [...rows].sort((a, b) => a.cohort.localeCompare(b.cohort) || a.week - b.week)) {
    const entry = by.get(row.cohort) ?? { cohort: row.cohort, size: row.size, cells: weeks.map(() => null) };
    by.set(row.cohort, entry);
    const index = row.week - from;
    if (index >= 0 && index < weeks.length && row.reached > 0) {
      entry.cells[index] = { week: row.week, active: row.active, reached: row.reached, share: row.active / row.reached, complete: row.complete, minimum: minimum(row) };
    }
  }
  return { weeks, cohorts: [...by.values()] };
}

/**
 * Since when a deleted bot's go-live day and days in use are kept (anonymized), so `bot_cohorts` (and `actives`) still
 * count it, as a UTC day: the day migrations/105_bot_days.sql deployed. Bots deleted before it are missing from the
 * grid, so its early weeks may look better than they were. null: not known (the note then names no day).
 */
export const KEPT_SINCE: string | null = "2026-10-20";

/** Who an `actives` series counts: people who messaged camel-builder, or outside bots in use. */
export type ActiveKind = "builders" | "bots";
/** Each kind's fields in an `actives` row. */
const ACTIVE_FIELDS = {
  builders: { day: "builders", week: "builders_7d", month: "builders_30d", new: "builders_new", returning: "builders_returning", back: "builders_back", lost: "builders_lost" },
  bots: { day: "bots", week: "bots_7d", month: "bots_30d", new: "bots_new", returning: "bots_returning", back: "bots_back", lost: "bots_lost" },
} as const satisfies Record<ActiveKind, Record<string, keyof OpsActiveDay>>;

/**
 * The Daily Active cards' three lines over `actives`' last `range` days (today, still going, the last): active that day,
 * in the 7 days ending it and in the 30 ending it (what product people call DAU, WAU and MAU).
 */
export function activeLines(rows: OpsActiveDay[], range: number, kind: ActiveKind): { days: string[]; day: number[]; week: number[]; month: number[] } {
  const shown = rows.slice(-range), fields = ACTIVE_FIELDS[kind];
  return { days: shown.map((row) => row.day), day: shown.map((row) => row[fields.day]), week: shown.map((row) => row[fields.week]), month: shown.map((row) => row[fields.month]) };
}

/** Fewest full days with someone active that a stickiness is worked out over. */
const STICKY_MIN_DAYS = 7;

/**
 * How sticky (DAU/MAU): the average day of the last 30 full UTC days (today, still going, left out) as a share of
 * everyone active in those 30 days, which is the last full day's 30-day count. While the 30 days begin before anyone
 * was active (the weeks after launch: actives answers those days as zeros), over the days from the first active one
 * instead, so they don't pull the average down; `days` says how many. Null with fewer than STICKY_MIN_DAYS of them, or
 * when nobody was active.
 */
export function stickiness(rows: OpsActiveDay[], kind: ActiveKind): { share: number; days: number } | null {
  const fields = ACTIVE_FIELDS[kind];
  const full = rows.slice(0, -1).slice(-30);
  const month = full.at(-1)?.[fields.month];
  const since = full.findIndex((row) => row[fields.day] > 0);
  if (!month || since < 0 || full.length - since < STICKY_MIN_DAYS) return null;
  const days = full.slice(since);
  return { share: total(days, (row) => row[fields.day]) / days.length / month, days: days.length };
}

/**
 * The 7 days ending each day, split by who they are (growth accounting): stacked above zero in this order, from zero up
 * (so what was gained, new and back, meets what was lost at zero), and lost below it. The 7 days' count is new +
 * returning + back, and its change on the 7 days before is new + back − lost.
 */
export const TURNOVER_PARTS = [
  { key: "new", label: "New" },
  { key: "back", label: "Back after a gap" },
  { key: "returning", label: "Returning" },
] as const;
export type TurnoverPart = (typeof TURNOVER_PARTS)[number]["key"];
export interface Turnover {
  days: string[];
  /** Per part, per day: above zero. */
  parts: Record<TurnoverPart, number[]>;
  /** Per day: below zero. */
  lost: number[];
  /** Per day: everyone active in the 7 days ending it. */
  active: number[];
}

/** The 7 days' new, back, returning and lost over `actives`' last `range` days, today (still going) the last. */
export function turnover(rows: OpsActiveDay[], range: number, kind: ActiveKind): Turnover {
  const shown = rows.slice(-range), fields = ACTIVE_FIELDS[kind];
  return {
    days: shown.map((row) => row.day),
    parts: { new: shown.map((row) => row[fields.new]), back: shown.map((row) => row[fields.back]), returning: shown.map((row) => row[fields.returning]) },
    lost: shown.map((row) => row[fields.lost]),
    active: shown.map((row) => row[fields.week]),
  };
}

/** One row per Discord server: the first of any given twice (the tool answers the biggest first). */
export function uniqueServers(rows: OpsServer[]): OpsServer[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.guild)) return false;
    seen.add(row.guild);
    return true;
  });
}
/** Servers with at least one outside bot: not the team's alone, with a bot of ours in it; each Discord server once. */
export const serversWithOutsideBot = (rows: OpsServer[]) => uniqueServers(rows).filter((row) => !row.team && row.bots.length > 0);

export const SIZE_BUCKETS = [
  { label: "1–10 members", most: 10 },
  { label: "11–50", most: 50 },
  { label: "51–250", most: 250 },
  { label: "251–1,000", most: 1_000 },
  { label: "1,000+", most: Infinity },
] as const;
/** Servers by member count; `unknown`: not counted yet. */
export function sizeBuckets(servers: OpsServer[]): { buckets: Array<{ label: string; value: number }>; unknown: number } {
  const buckets = SIZE_BUCKETS.map((bucket) => ({ label: bucket.label as string, value: 0 }));
  let unknown = 0;
  for (const server of servers) {
    if (server.members === null) unknown++;
    else buckets[SIZE_BUCKETS.findIndex((bucket) => server.members! <= bucket.most)].value++;
  }
  return { buckets, unknown };
}

/**
 * Personal or community: personal when it has 10 members or fewer, or its owner built one of its bots and it is small
 * (50 members or fewer) and not a Community server; community when its size is known and it is neither; unknown
 * while Discord hasn't said its size. A big server whose owner built a bot is still a community.
 */
export function serverKind(server: OpsServer): "Personal" | "Community" | "" {
  if (server.members === null) return "";
  if (server.members <= 10 || (server.owner_is_builder === true && server.community !== true && server.members <= 50)) return "Personal";
  return "Community";
}
export function serverKinds(servers: OpsServer[]): { personal: number; community: number; unknown: number } {
  let personal = 0, community = 0, unknown = 0;
  for (const server of servers) {
    const kind = serverKind(server);
    if (kind === "Personal") personal++;
    else if (kind === "Community") community++;
    else unknown++;
  }
  return { personal, community, unknown };
}

const languageNames = (() => {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" });
  } catch {
    return null;
  }
})();
/** "en-US" → "English"; one language for all its regions. */
export function languageOf(locale: string): string {
  const code = locale.split("-")[0];
  try {
    return languageNames?.of(code) ?? code;
  } catch {
    return code;
  }
}
/**
 * Community servers by main language (Discord's preferred locale), as percent of those known; past `most`, the rest are
 * "Other". Only Community servers: Discord sets every other server's to English (en-US), whatever its people speak.
 * `unknown`: Community servers whose language isn't known yet.
 */
export function languages(servers: OpsServer[], most = 6): { items: Array<{ key: string; label: string; value: number; servers: number }>; unknown: number; communities: number } {
  const counts = new Map<string, number>();
  let known = 0;
  const communities = servers.filter((server) => server.community === true);
  for (const server of communities) {
    if (!server.locale) continue;
    known++;
    const language = languageOf(server.locale);
    counts.set(language, (counts.get(language) ?? 0) + 1);
  }
  const ranked = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const kept = ranked.length > most ? ranked.slice(0, most - 1) : ranked;
  const rest = ranked.length > most ? total(ranked.slice(most - 1), (entry) => entry[1]) : 0;
  const items = [...kept, ...(rest ? [["Other", rest] as [string, number]] : [])].map(([label, count]) => ({ key: label, label, servers: count, value: (count / known) * 100 }));
  return { items, unknown: communities.length - known, communities: communities.length };
}

/** How chatty each server is: what bots there saw a day over the last 7 days (its own used and heard events), busiest first. */
export function chatty(servers: OpsServer[]): Array<{ guild: string; name: string; members: number | null; perDay: number; usedPerDay: number }> {
  return servers
    .map((server) => ({ guild: server.guild, name: server.name, members: server.members, perDay: ((server.used_7d ?? 0) + (server.heard_7d ?? 0)) / 7, usedPerDay: (server.used_7d ?? 0) / 7 }))
    .filter((server) => server.perDay > 0)
    .sort((a, b) => b.perDay - a.perDay);
}

/** Live outside bots by how many servers they're in (five channels of one server are one): none, 1, 2, 3 or more. */
export function serversPerBot(bots: OpsBot[]): number[] {
  const counts = [0, 0, 0, 0];
  for (const bot of outside(bots)) if (bot.live_version !== null) counts[Math.min(3, bot.servers)]++;
  return counts;
}

/** Live outside bots on their owner's own Discord app, or on the shared camel app. */
export function runsOn(bots: OpsBot[]): { own: number; shared: number } {
  const live = outside(bots).filter((bot) => bot.live_version !== null);
  const own = live.filter((bot) => bot.runs_on.startsWith("own app")).length;
  return { own, shared: live.length - own };
}

/** The profiler's categories (src/ops/profiler.ts CATEGORIES), in plain words, with what each means. */
export const CATEGORIES = [
  { key: "moderation", label: "Moderation", definition: "Keeps a server safe: automod, warnings, bans, anti-raid" },
  { key: "staff", label: "Staff", definition: "Runs a staff team: infractions, promotions, shifts" },
  { key: "roleplay", label: "Roleplay", definition: "Runs a roleplay server or group: sessions, departments, IDs" },
  { key: "support", label: "Support", definition: "Tickets and help desks" },
  { key: "economy", label: "Economy", definition: "Coins, shops, levels and ranks" },
  { key: "games", label: "Games", definition: "Minigames, trivia, dice, giveaways" },
  { key: "ai_chat", label: "AI chat", definition: "Talks with people: AI helpers, character bots" },
  { key: "community", label: "Community", definition: "Welcomes, verification, role menus, announcements, partnerships" },
  { key: "utility", label: "Utility", definition: "Timers, reminders, polls, slideshows" },
  { key: "starter", label: "Starter", definition: "Still the starter template, or a test" },
  { key: "other", label: "Other", definition: "None of these" },
] as const;
export const categoryLabel = (key: string | null) => (key ? (CATEGORIES.find((category) => category.key === key)?.label ?? key) : "");

const TAG_LABELS: Record<string, string> = {
  among_us: "Among Us", fnaf: "FNAF", pokemon: "Pokémon", airline: "Airline roleplay", police_rp: "Police roleplay", military_rp: "Military roleplay",
};
/** "minecraft" → "Minecraft", "police_rp" → "Police roleplay". */
export const tagLabel = (tag: string) => TAG_LABELS[tag] ?? tag.charAt(0).toUpperCase() + tag.slice(1).replaceAll("_", " ");

/** What a bot uses (src/ops/profiler.ts FEATURES), in plain words. */
const FEATURE_LABELS: Record<string, string> = {
  slash_commands: "Slash commands", modals: "Forms", schedules: "Schedules", ai_agents: "AI agents", tools: "Tools for its AI", reactions: "Reactions",
  members: "Member joins and leaves", moderation: "Moderation", roles: "Roles", channels: "Channels", history: "Reads past messages", ai: "AI replies",
  images: "Makes images", transcribe: "Voice to text", web_fetch: "Calls websites", database: "Saves data", dynamic_schedules: "Timers set while it runs",
};
export const featureLabel = (feature: string) => FEATURE_LABELS[feature] ?? feature.replaceAll("_", " ");

/** Why the profiler says a bot needs a look (src/ops/profiler.ts RISK_REASONS), in plain words. */
const RISK_LABELS: Record<string, string> = {
  mass_damage: "Could wreck a server: bans, kicks or deletes everyone or everything at once",
  fake_accounts: "Makes or runs fake accounts",
  steals_logins: "Takes people's logins, passwords or tokens",
  spam: "Sends spam or mass messages",
  scam: "Tricks people out of money, items or accounts",
  harassment: "Targets or bullies people",
  adult: "Sexual content",
  hidden_instructions: "Has text meant to steer an AI reviewer",
  model_refused: "The AI reviewer wouldn't read it",
};
export const riskLabel = (reason: string) => RISK_LABELS[reason] ?? reason.replaceAll("_", " ");

export interface Insights {
  /** Outside published bots the profiler has a profile of (a category). */
  profiled: number;
  /** Outside published bots it hasn't looked at yet. */
  waiting: number;
  /** Every category, most bots first, Starter and Other last (they say least about what bots do). */
  categories: Array<{ key: string; label: string; definition: string; value: number }>;
  /** Tags on profiled bots, most first; `untagged`: profiled bots with none. */
  tags: Array<{ key: string; label: string; value: number }>;
  untagged: number;
  /** Each feature's share of profiled bots, in percent, most used first. */
  features: Array<{ key: string; label: string; value: number }>;
}

/** What outside published bots do, from bot_insights' rows. */
export function insightRollup(rows: OpsBotInsight[]): Insights {
  const theirs = outside(rows);
  const profiled = theirs.filter((row) => row.category !== null);
  const tally = (values: string[]) => {
    const counts = new Map<string, number>();
    for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
    return counts;
  };
  const categories = tally(profiled.map((row) => row.category!));
  const tags = tally(profiled.flatMap((row) => [...new Set(row.tags)]));
  const features = tally(profiled.flatMap((row) => [...new Set(row.features)]));
  const LAST = ["starter", "other"];
  return {
    profiled: profiled.length,
    waiting: theirs.filter((row) => row.status === null).length,
    categories: CATEGORIES.map((category) => ({ key: category.key as string, label: category.label as string, definition: category.definition as string, value: categories.get(category.key) ?? 0 }))
      .sort((a, b) => LAST.indexOf(a.key) - LAST.indexOf(b.key) || b.value - a.value),
    tags: [...tags].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([key, value]) => ({ key, label: tagLabel(key), value })),
    untagged: profiled.filter((row) => !row.tags.length).length,
    features: [...features].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([key, value]) => ({ key, label: featureLabel(key), value: (value / profiled.length) * 100 })),
  };
}

/** A person in the Top builders table: where they came from in words, and their bots' names to search by. */
export type BuilderRow = OpsUser & { came_from: string; bot_names: string; apps: string; needs_token: boolean };
export function builderRows(users: OpsUser[], bots: OpsBot[]): BuilderRow[] {
  const names = new Map<string, string[]>();
  for (const bot of bots) names.set(bot.owner_id, [...(names.get(bot.owner_id) ?? []), bot.name ?? ""]);
  return users.map((user) => ({
    ...user, came_from: cameFrom(sourceOf(user)), bot_names: (names.get(user.id) ?? []).join(" "),
    // Their own Discord apps as words, to sort and search by: "Mochi App (Needs a new token)".
    apps: user.own_apps.map((app) => `${app.name} (${appStatus(app.status).label})`).join(", "),
    needs_token: user.own_apps.some((app) => app.status === "needs_token"),
  }));
}
/** Every word of the query, in any order: "needs token" finds "Needs a new token". */
const hasWords = (text: string, query: string) => query.trim().toLowerCase().split(/\s+/).every((word) => text.toLowerCase().includes(word));
/** By name, bot names, own apps and their status, or where they came from; the team's only when asked. */
export const filterBuilders = (rows: BuilderRow[], query: string, team: boolean) =>
  rows.filter((row) => (team || !row.team) && (!query.trim() || hasWords(`${row.name} ${row.bot_names} ${row.apps} ${row.came_from} ${sourceOf(row)}`, query)));

/** A bot in the bots table: what the profiler says it does (nothing for a draft, or one it hasn't looked at yet). */
export type BotRow = OpsBot & { category: string | null; kind: string; tags: string; summary: string | null };
export function botRows(bots: OpsBot[], insights: OpsBotInsight[] | undefined): BotRow[] {
  const by = new Map((insights ?? []).map((row) => [row.id, row]));
  return bots.map((bot) => {
    const insight = by.get(bot.id);
    const category = insight?.category ?? null;
    return { ...bot, category, kind: categoryLabel(category), tags: (insight?.tags ?? []).map(tagLabel).join(", "), summary: insight?.summary ?? null };
  });
}
/** By name, owner, what it runs on, kind, tags or what it does, in one category or all; the team's only when asked. */
export const filterBotRows = (rows: BotRow[], query: string, team: boolean, category: string | null = null) =>
  rows.filter((row) => (team || !row.team) && (!category || row.category === category) &&
    (!query.trim() || has(`${row.name ?? ""} ${row.owner ?? ""} ${row.runs_on} ${row.kind} ${row.tags} ${row.summary ?? ""}`, query)));

// --- Spend (Health): what AI cost, what it went to, who and which bots (the `spend` tool, src/ops/spend.ts) ---

/** What a day's spend went to, in plain words, bottom of the stack first: the spend tool's columns, each dollar in one. */
export const SPEND_KINDS = [
  { key: "builder_usd", label: "camel-builder", definition: "People building bots: their chats with camel-builder, and its helpers working on their bots" },
  { key: "previews_usd", label: "Test runs", definition: "Trying bots out before publishing them: the AI they used in their test channels" },
  { key: "bots_usd", label: "Bots' own AI", definition: "Published bots using AI in Discord: their answers, images, voice notes and agents" },
  { key: "profiler_usd", label: "Bot profiler", definition: "Our tool that reads published bots for this dashboard" },
  { key: "team_usd", label: "Team accounts", definition: "Our own accounts' building, test runs and bots, kept apart unless they're counted in" },
  { key: "other_usd", label: "Not matched to anyone", definition: "camelRun's total less everything above: our test servers, which share camelRun, and spend we couldn't match to a person, bot or the profiler (a reply just before midnight read too late, or a day before we kept this)" },
] as const;
export type SpendKind = (typeof SPEND_KINDS)[number]["key"];
export const spendLabel = (kind: SpendKind) => SPEND_KINDS.find((entry) => entry.key === kind)!.label;

/** Dollars and cents ("$1,234.56"); a little under a cent "under $0.01"; unknown "—". */
export function money(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  if (value > 0 && value < 0.005) return "under $0.01";
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
/** Whole dollars from $100 ("$1,350"), cents below. */
export const dollars = (value: number | null | undefined) => (value != null && value >= 100 ? `$${Math.round(value).toLocaleString("en-US")}` : money(value));

/** A UTC day (YYYY-MM-DD) as "Oct 13". */
export const shortDay = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

export interface SpendBar {
  day: string;
  parts: Record<SpendKind, number>;
  /** camelRun's total for the day; null: not known that far back. */
  total: number | null;
  /** What our records counted past that total. */
  over: number;
}

/**
 * The spend chart's days, oldest first, and the kinds it shows: each one spent on in the window (the team's only while
 * it is kept apart), and "not matched to anyone" whenever a day's total is known (it is what is left of it).
 */
export interface SpendDays {
  bars: SpendBar[];
  kinds: SpendKind[];
  /** Days whose total isn't known. */
  unknown: number;
}
export function spendBars(spend: OpsSpend): SpendDays {
  const bars = spend.rows.map((row: OpsSpendDay): SpendBar => ({
    day: row.day, total: row.camelrun_usd, over: row.over_usd ?? 0,
    parts: { builder_usd: row.builder_usd, previews_usd: row.previews_usd, bots_usd: row.bots_usd, profiler_usd: row.profiler_usd, team_usd: row.team_usd ?? 0, other_usd: row.other_usd ?? 0 },
  }));
  const kinds = SPEND_KINDS.map((entry) => entry.key).filter((kind) => (kind === "other_usd" ? bars.some((bar) => bar.total !== null) : bars.some((bar) => bar.parts[kind] > 0)));
  return { bars, kinds, unknown: bars.filter((bar) => bar.total === null).length };
}

/**
 * What the window's days can't say, as calm, true notes: days before camelRun's total was read; days before camel-builder's
 * spend was read as it went (rebuilt from its history, or still to be); days our records counted past camelRun's meter.
 */
export function spendNotes(spend: OpsSpend): string[] {
  const { summary, rows } = spend;
  const notes: string[] = [];
  if (rows.some((row) => row.camelrun_usd === null)) {
    notes.push(summary.camelrun_known_from
      ? `camelRun's daily total starts on ${shortDay(summary.camelrun_known_from)}: before then, only what we counted ourselves shows.`
      : "camelRun's daily total hasn't been read yet (it is read every 5 minutes): for now, only what we counted ourselves shows.");
  }
  const readFrom = summary.builder_read_from;
  if (readFrom && rows.length && rows[0].day < readFrom) {
    const rebuilding = summary.builder_rebuilt === "running" ? "is being" : "will be";
    const totals = rows.some((row) => row.day < readFrom && row.camelrun_usd !== null);
    notes.push(summary.builder_rebuilt === "done"
      ? `Before ${shortDay(readFrom)}, camel-builder's spend is rebuilt from its chat history, which leaves out summaries of long chats and voice notes, so it may read a little low.`
      : totals
        ? `Before ${shortDay(readFrom)} we only know the daily total: camel-builder's part ${rebuilding} rebuilt from its chat history, and shows as not matched to anyone until then.`
        : `Before ${shortDay(readFrom)}, camel-builder's spend ${rebuilding} rebuilt from its chat history: it shows here once that's done.`);
  }
  const over = rows.filter((row) => (row.over_usd ?? 0) > 0);
  if (over.length) {
    const extra = over.reduce((sum, row) => sum + (row.over_usd ?? 0), 0);
    notes.push(`On ${over.length === 1 ? shortDay(over[0].day) : `${count(over.length)} days`} we counted ${money(extra)} more than camelRun did (a reply that ran past midnight, or a price estimate), so nothing shows as not matched to anyone there.`);
  }
  return notes;
}

export interface SpendTile {
  key: "projected" | "window" | "builder" | "bot";
  label: string;
  value: string;
  sub: string;
  /** What it counts: the tile's hover. */
  definition: string;
  /** Of the cap, for a meter (the projection's). */
  share?: number | null;
}

/** The Spend section's four figures: the month's end at the recent pace against the cap, the window's total, and spend per active builder and per bot used. */
export function spendTiles(spend: OpsSpend): SpendTile[] {
  const { summary } = spend;
  const { window } = summary;
  const cap = summary.cap_usd ?? null;
  const projected = summary.projected_month_usd ?? null;
  const rate = summary.daily_rate_usd ?? null;
  const pace = rate === null ? "" : summary.rate_days ? ` · ${money(rate)} a day, the last ${count(summary.rate_days)} ${summary.rate_days === 1 ? "day" : "days"}` : ` · ${money(rate)} a day so far`;
  const counted = window.builder_usd + window.previews_usd + window.bots_usd + window.profiler_usd + (window.team_usd ?? 0);
  const who = summary.team_included ? "" : ", team accounts left out";
  return [
    {
      key: "projected", label: "This month, at this pace", value: dollars(projected),
      sub: summary.month_spent_usd != null ? `${dollars(summary.month_spent_usd)} so far${cap ? ` of the ${dollars(cap)} cap` : ""}${pace}` : "Not read yet",
      definition: "camelRun's spend this UTC month so far, and each day left at the average of the last full days. All of camelRun, as its cap counts it: test servers and our own accounts included.",
      share: projected !== null && cap ? projected / cap : null,
    },
    {
      key: "window", label: window.days === 1 ? "Today so far" : `In these ${count(window.days)} days`, value: window.camelrun_days ? money(window.camelrun_usd) : "—",
      sub: window.camelrun_days ? `${money(counted)} matched to what it went to · ${money(window.other_usd)} not matched to anyone` : "camelRun's daily total isn't read yet",
      definition: "camelRun's total for the days shown, today's so far included, and how much of it we could match to camel-builder, test runs, bots, the profiler or the team.",
    },
    {
      key: "builder", label: "Per active builder", value: money(summary.per_active_builder_usd),
      sub: summary.active_builders != null ? `camel-builder and test runs, ${count(summary.active_builders)} ${summary.active_builders === 1 ? "person" : "people"} messaged it${who}` : "",
      definition: "What camel-builder and test runs cost in these days, divided by the people who messaged camel-builder in them.",
    },
    {
      key: "bot", label: "Per bot used", value: money(summary.per_bot_used_usd),
      sub: summary.bots_used != null ? `bots' own AI, ${count(summary.bots_used)} ${summary.bots_used === 1 ? "bot" : "bots"} in use${who}` : "",
      definition: "What bots' own AI cost in these days, divided by the bots in use in them: used by people (a command or button, or something a bot did with a message, schedule or join, quietly too), or with their AI at work.",
    },
  ];
}

// --- Support: who's stuck (blockers, reports) and which bots need a look (bot_insights) ---

/**
 * Why the profiler flags a bot, in a few plain words, most serious first: the order the list is sorted in. Taking
 * people's accounts, wrecking servers and scams first; the AI reviewer declining to read a bot last (no sign of harm by
 * itself). A reason not named here goes just before that.
 */
export const RISK_REASONS = [
  { key: "steals_logins", label: "Steals logins" },
  { key: "mass_damage", label: "Raid tool" },
  { key: "scam", label: "Scam" },
  { key: "fake_accounts", label: "Fake accounts" },
  { key: "spam", label: "Spam" },
  { key: "harassment", label: "Harassment" },
  { key: "adult", label: "Sexual content" },
  { key: "hidden_instructions", label: "Tries to steer the AI reviewer" },
  { key: "model_refused", label: "AI wouldn't read it" },
] as const;
const REFUSED = "model_refused";
export const riskShort = (reason: string) => RISK_REASONS.find((entry) => entry.key === reason)?.label ?? reason.replaceAll("_", " ");
/** A reason's rank: 0 the most serious; one not on the list (or none given) just before the refusal. */
const UNKNOWN_RANK = RISK_REASONS.length - 1.5;
const riskRank = (reason: string) => {
  const index = RISK_REASONS.findIndex((entry) => entry.key === reason);
  return index < 0 ? UNKNOWN_RANK : index;
};

/** A flagged bot in the Needs a look table: its owner's id (from the bots tool), how serious its worst reason is (higher, worse), and its reasons as words. */
export type FlaggedRow = OpsBotInsight & { owner_id: string | null; serious: number; why: string };
export interface Flagged {
  /** Outside bots flagged for a reason of their own, the most serious first, then the latest looked at. */
  flagged: FlaggedRow[];
  /** Outside bots flagged only because the AI reviewer wouldn't read them: no sign of harm by itself. The latest first. */
  refused: FlaggedRow[];
}
export function flaggedBots(insights: OpsBotInsight[], bots: OpsBot[]): Flagged {
  const owners = new Map(bots.map((bot) => [bot.id, bot.owner_id]));
  const rows = outside(insights)
    .filter((row) => row.risk === "review")
    .map((row): FlaggedRow => {
      const worst = row.risk_reasons.length ? Math.min(...row.risk_reasons.map(riskRank)) : UNKNOWN_RANK;
      return { ...row, owner_id: owners.get(row.id) ?? null, serious: RISK_REASONS.length - worst, why: row.risk_reasons.map(riskShort).join(", ") };
    })
    .sort((a, b) => b.serious - a.serious || (b.profiled_at ?? "").localeCompare(a.profiled_at ?? "") || (a.name ?? "").localeCompare(b.name ?? ""));
  const onlyRefused = (row: FlaggedRow) => row.risk_reasons.length > 0 && row.risk_reasons.every((reason) => reason === REFUSED);
  return { flagged: rows.filter((row) => !onlyRefused(row)), refused: rows.filter(onlyRefused) };
}
/** By bot, owner, why or what it does. */
export const filterFlagged = (rows: FlaggedRow[], query: string) =>
  rows.filter((row) => !query.trim() || hasWords(`${row.name ?? ""} ${row.owner ?? ""} ${row.why} ${row.summary ?? ""}`, query));

/** What got a person stuck, in plain words, in this order: the table's chips. */
export const STUCK_KINDS = [
  { key: "budget", label: "hit their budget", definition: "camel-builder turned them away: they had used up the day's AI budget" },
  { key: "errors", label: "camel-builder hit an error", definition: "One of camel-builder's tools, or a whole reply, failed for them (a tool it called wrongly and tried again counts too)" },
  { key: "refusals", label: "the AI refused", definition: "The AI provider's safety filter refused a reply to them" },
  { key: "reports", label: "reported a problem", definition: "camel-builder sent us an issue report for them, or they asked for help (Get help)" },
  { key: "token", label: "their app needs a new token", definition: "One of their own Discord apps stopped working: Discord refused its token" },
  { key: "off", label: "their app is turned off", definition: "One of their own Discord apps is turned off" },
] as const;
export type StuckKind = (typeof STUCK_KINDS)[number]["key"];

/** A person in the People who got stuck table: what happened, each with how many times, the times added up, and the latest. */
export type StuckRow = OpsBlocker & {
  what: Array<{ key: StuckKind; times: number }>;
  /** Budget hits, errors, refusals and reports added up; an app to fix is a state, not counted. */
  times: number;
  /** The latest of them, or (for an app alone) when Discord last refused its token. */
  last: string | null;
  happened: string;
};
export function stuckPeople(rows: OpsBlocker[]): StuckRow[] {
  return rows
    .map((row): StuckRow => {
      const times: Record<StuckKind, number> = {
        budget: row.budget, errors: row.tool_errors + row.turn_errors, refusals: row.refusals, reports: row.reports, token: row.apps_need_token, off: row.apps_turned_off,
      };
      const what = STUCK_KINDS.filter((kind) => times[kind.key] > 0).map((kind) => ({ key: kind.key, times: times[kind.key] }));
      return {
        ...row, what, times: times.budget + times.errors + times.refusals + times.reports, last: row.last_at ?? row.app_refused_at,
        happened: what.map((entry) => STUCK_KINDS.find((kind) => kind.key === entry.key)!.label).join(", "),
      };
    })
    .filter((row) => row.what.length > 0);
}
/** By name or what happened ("budget", "token"). */
export const filterStuck = (rows: StuckRow[], query: string) => rows.filter((row) => !query.trim() || hasWords(`${row.name} ${row.happened}`, query));

/**
 * A bot failing a lot, as `blockers` picks them (src/ops/queries.ts FAILING_BOTS, before its cap): at least `failed`
 * failures in the window, on at least `share` of all its events (used, quiet, heard and AI work alike: every time its
 * code ran), so a few of a builder's own tries, or one bad message in thousands, don't count. Here for the words only.
 */
export const FAILING = { failed: 5, share: 0.1 } as const;
/** A failing bot as its table shows it: the share of its events that failed, of its failures its most common reason's, and that in words. */
export type FailingRow = OpsFailingBot & { share: number; reason_share: number | null; problem: string };
const FAILURE_REASONS: Record<string, string> = {
  code: "Its code threw an error", cpu: "Used too much CPU", memory: "Used too much memory", wall: "Took too long", host: "Our runtime failed", agent: "Its AI agent failed",
};
export const failureReason = (reason: string | null) => (reason ? FAILURE_REASONS[reason] ?? "Failed" : "Failed");
/** The bots `blockers` says fail a lot, the most failures first, as the table shows them. */
export function failingBots(bots: OpsFailingBot[]): FailingRow[] {
  return bots
    .map((bot): FailingRow => ({
      ...bot, share: bot.failed / Math.max(bot.events, bot.failed, 1), reason_share: bot.reason_failed !== null && bot.failed ? bot.reason_failed / bot.failed : null,
      problem: `${failureReason(bot.reason)}${bot.error ? `: ${bot.error}` : ""}`,
    }))
    .sort((a, b) => b.failed - a.failed || b.share - a.share || a.id.localeCompare(b.id));
}
/** A share as a whole percent ("12%"); a little over nothing, "under 1%". */
export const percent = (share: number) => (share > 0 && share < 0.005 ? "under 1%" : `${Math.round(share * 100)}%`);

/** The first UTC day of the last `days`, today's included, as `blockers` counts them: its midnight, ISO. */
export const windowStart = (days: number, now = Date.now()) => new Date((Math.floor(now / DAY) - (days - 1)) * DAY).toISOString();
/**
 * The issue reports `blockers` counts, newest first: from `since` (its window's first UTC midnight), of outside people
 * who are still here (the team's left out, and one whose sender is gone too, as the figures leave them out).
 */
export function outsideReports(reports: OpsReport[], users: OpsUser[], since: string): OpsReport[] {
  const team = new Set(users.filter((user) => user.team).map((user) => user.id));
  return reports
    .filter((report) => report.user_id && !team.has(report.user_id) && report.at !== null && report.at >= since)
    .sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
}
export const reportKind = (kind: string) => (kind === "bug" ? "Bug" : kind === "feedback" ? "Feedback" : kind === "help" ? "Help request" : kind);

export interface BlockerTile {
  key: "budget" | "errors" | "refusals" | "reports" | "apps" | "failing";
  label: string;
  value: number;
  sub: string;
  definition: string;
}
const people = (n: number) => `${count(n)} ${n === 1 ? "person" : "people"}`;
const times = (n: number) => `${count(n)} ${n === 1 ? "time" : "times"}`;
/** The Support tab's six figures, outside people only: blockers' window (apps: right now) and the failing bots. */
export function blockerTiles(blockers: OpsBlockers): BlockerTile[] {
  const { rows } = blockers;
  const sum = (value: (row: OpsBlocker) => number) => total(rows, value);
  const who = (value: (row: OpsBlocker) => number) => rows.filter((row) => value(row) > 0).length;
  const errors = (row: OpsBlocker) => row.tool_errors + row.turn_errors;
  const apps = (row: OpsBlocker) => row.apps_need_token + row.apps_turned_off;
  return [
    {
      key: "budget", label: "Hit their daily budget", value: who((row) => row.budget), sub: `turned away ${times(sum((row) => row.budget))}`,
      definition: "People camel-builder turned away because they had used up the day's AI budget. Each message it turned away is one time.",
    },
    {
      key: "errors", label: "camel-builder errors", value: sum(errors), sub: `for ${people(who(errors))} · ${count(sum((row) => row.tool_errors))} in tools, ${count(sum((row) => row.turn_errors))} failed replies`,
      definition: "Times one of camel-builder's tools failed for someone, or a whole reply failed. Refusals are counted apart. A tool camel-builder called with wrong details and then called again counts too: those can't be told apart yet, so this reads a little high.",
    },
    {
      key: "refusals", label: "Refused by the AI", value: sum((row) => row.refusals), sub: `for ${people(who((row) => row.refusals))}`,
      definition: "Replies the AI provider's safety filter refused, so camel-builder couldn't help with that request.",
    },
    {
      key: "reports", label: "Issue reports", value: sum((row) => row.reports), sub: `from ${people(who((row) => row.reports))}`,
      definition: "Bug reports and feedback camel-builder sent us for people, and help requests people sent us from Get help.",
    },
    {
      key: "apps", label: "Own apps to fix", value: sum(apps), sub: `right now · ${count(sum((row) => row.apps_need_token))} need a new token, ${count(sum((row) => row.apps_turned_off))} turned off`,
      definition: "People's own Discord apps that don't work right now: Discord refused the token, or the app is turned off. However long ago it started.",
    },
    {
      key: "failing", label: "Bots failing a lot", value: blockers.bots.length, sub: `at least ${FAILING.failed} failures, ${percent(FAILING.share)} of their events`,
      definition: `Outside bots whose code failed at least ${FAILING.failed} times and on at least ${percent(FAILING.share)} of everything they ran on.`,
    },
  ];
}

/** What the blockers chart stacks per UTC day, bottom first, each in its own slot. */
export const BLOCKER_PARTS = [
  { key: "budget", label: "Hit their budget", value: (day: OpsBlockerDay) => day.budget },
  { key: "errors", label: "camel-builder errors", value: (day: OpsBlockerDay) => day.tool_errors + day.turn_errors },
  { key: "refusals", label: "Refused by the AI", value: (day: OpsBlockerDay) => day.refusals },
  { key: "reports", label: "Issue reports", value: (day: OpsBlockerDay) => day.reports },
] as const;

/** The watcher's checks (src/ops/watcher.ts), in plain words. */
export const CHECKS: Record<string, string> = {
  bot_failures: "Bot events failing", mass_moderation: "A bot moderating many people at once", missing_permissions: "A bot missing Discord permissions",
  silent_bot: "Bot went quiet", app_status: "Own app needs a fix", app_gateway: "Own app can't connect", app_loop: "Own app keeps reconnecting",
  gateway: "Shared gateway trouble", gateway_missing: "Shared gateway not running", smoke: "Post-deploy smoke failed", agent_turns: "Agent turns failing",
  inbox_backlog: "Events waiting too long", inbox_retries: "Events retried many times", inbox_dropped: "Events given up on", builder_tool: "camel-builder tool errors",
  builder_turns: "camel-builder replies failed", builder_refusals: "camel-builder blocked by the AI provider", http_5xx: "Server errors",
  funnel_drop: "New user stuck", builder_budget: "Hit the daily builder budget", slow_drain: "Slow handover on a deploy", camelrun_spend: "camelRun spend",
  guild_count: "Shared app nearing Discord's server limit", signin_failures: "Sign-in with Discord failing", signups_quiet: "No sign-ups for a while",
  hidden_channels: "A bot can't see some of its channels", privileged_intents: "Shared app nearing Discord's review line",
};
/** The watcher's classes (src/ops/watcher.ts CHECK_CLASS): who hears of a finding. The triage agent's themes are `feature`. */
export const CLASS_LABELS: Record<string, string> = { platform_fault: "platform fault", user_fault: "user fault", product_signal: "product signal", quiet: "quiet", feature: "feature" };

/** A theme the triage agent made from people's reports, not from findings (src/ops/triage-view.ts THEME_KEY). */
export const isTheme = (key: string) => /^(?:feature|report):/.test(key);
/** A problem's key in words: its check's ("Bot events failing"), an alarm's name, or a theme's ("Feature: dark mode"). */
export function problemLabel(key: string, check?: string | null): string {
  const [kind, rest = ""] = key.split(/:(.*)/s);
  if (isTheme(key)) return `${kind === "feature" ? "Feature" : "Report"}: ${rest.replaceAll("-", " ")}`;
  if (kind === "alarm") return `Alarm: ${rest}`;
  return CHECKS[check ?? kind] ?? check ?? kind;
}

/** What the triage agent will do next (its `next`: an action, then why), as a short label and the reason. */
export function nextStep(next: string | null | undefined): { action: string; why: string } {
  if (!next) return { action: "—", why: "" };
  const match = /^([a-z_]+)(.*)$/s.exec(next);
  if (!match) return { action: next, why: "" };
  const [, verb, after] = match;
  const colon = after.indexOf(": ");
  const why = colon >= 0 ? after.slice(colon + 2) : after.replace(/^[\s,]+/, "");
  const later = /^ in a later run/.test(after);
  const labels: Record<string, string> = {
    upsert_issue: after.startsWith(": it is back") ? "Reopen its issue" : after.startsWith(" with new requesters") ? "Add requesters" : "File an issue",
    comment_issue: "Comment", close_issue: "Close its issue", label_issue: "Label", draft_reply: "Draft replies", draft_requester_note: "Note for requesters",
    set_status: later ? "Check the code, later" : "Check the code", nothing: "Nothing",
  };
  return { action: labels[verb] ?? verb.replaceAll("_", " "), why };
}

/** Where an issue stands, in a word or two: open, closed (by a person), held by a person's label, filed in the dry run only. */
export function issueState(issue: OpsTriageIssue | null, dryRunTitle?: string): { label: string; tone?: "ok" | "bad" } {
  if (!issue) return { label: dryRunTitle ? "Dry run only" : "No issue" };
  if (issue.held_label) return { label: `Held: ${issue.held_label}` };
  if (issue.state === "open") return { label: "Open", tone: "bad" };
  return { label: issue.closed_by ? `Closed by ${issue.closed_by}` : "Closed", tone: "ok" };
}

/** One row of the Triage tab's tables: a problem (from `rows`) or a theme or older issue (from `others`), flat for sorting. */
export interface TriageRow {
  id: string;
  key: string;
  /** The key in words (problemLabel): the first column, sorted A to Z. */
  problem: string;
  class: string;
  severity: string | null;
  /** The issue's title as the agent wrote it, or the dry run's would-be title; "" without one. */
  title: string;
  /** issueState's label. */
  state: string;
  open: number | null;
  affected: number | null;
  oldest_open: string | null;
  last_seen: string | null;
  requesters: number | null;
  next: string;
  issue: OpsTriageIssue | null;
  dry_run_title?: string;
}
/**
 * The Triage tab's three lists: problems with an issue (an open one, or closed within the window, the dry run's
 * would-be ones included), problems without one, and the themes from people's reports. Issues whose findings are gone
 * go with the problems that have one.
 */
export function triageLists(triage: OpsTriage): { filed: TriageRow[]; unfiled: TriageRow[]; themes: TriageRow[] } {
  const problems = triage.rows.map((row): TriageRow => ({
    id: row.key, key: row.key, problem: problemLabel(row.key, row.check), class: row.class, severity: row.severity, title: row.issue?.title ?? "", state: issueState(row.issue).label,
    open: row.open, affected: row.affected, oldest_open: row.oldest_open, last_seen: row.last_seen ?? null, requesters: null, next: row.next, issue: row.issue,
  }));
  const others = triage.others.map((row): TriageRow => ({
    id: row.key, key: row.key, problem: problemLabel(row.key), class: row.class, severity: null, title: row.issue?.title ?? row.dry_run_title ?? "",
    state: issueState(row.issue, row.dry_run_title).label, open: null, affected: null, oldest_open: null, last_seen: null, requesters: row.requesters ?? null, next: row.next,
    issue: row.issue, dry_run_title: row.dry_run_title,
  }));
  return {
    filed: [...problems.filter((row) => row.issue), ...others.filter((row) => !isTheme(row.key))],
    unfiled: problems.filter((row) => !row.issue),
    themes: others.filter((row) => isTheme(row.key)),
  };
}
/** The triage agent's mode in words; null where it is off on this node (summary.note says why). */
export const triageMode = (mode: string) =>
  mode === "off_on_this_node" ? null : mode === "dry-run" ? "Dry run" : mode === "on" ? "Live" : mode === "off" ? "Writes off" : mode;
