import type { MockState } from "./db";
import { mockOpsCreators } from "./creators";
import { REFERRAL_CREDITS } from "@shared/referral-copy";
import { TIER_LIMITS } from "@shared/tiers";
import type { Api } from "../contract";
import {
  ApiError, type OpsActiveDay, type OpsBlocker, type OpsBlockerDay, type OpsBlockers, type OpsBot, type OpsBotCohort, type OpsBotInsight, type OpsBotInsights, type OpsCohort, type OpsDay,
  type OpsFailingBot, type OpsFinding,
  type OpsHealth, type OpsHour, type OpsMoney, type OpsMoneyDay, type OpsRange, type OpsReport, type OpsServer, type OpsSignup, type OpsSpend, type OpsSpendDay, type OpsTestServers, type OpsUser,
} from "../types";
import { triageOf, triageProblemOf } from "./ops-triage";

/**
 * The team's dashboard in mock mode: made-up rows shaped as /ops/mcp's tools answer them, the same on every load (so
 * screenshots and tests see the same page). The mock's person is on the team only with `?mockOps=team` (this page
 * load); without, they aren't (403), as most people aren't. `fail`: on the team, but every tool fails; `slow`: they
 * take a few seconds; `fresh`: just after a release, before the profiler's first rounds and the servers' first count
 * (no insights, no server sizes, languages or events of their own, no sign-up weeks yet; the triage agent in its dry
 * run); `busy`: a week like production's, with many bots flagged by the profiler and many more people stuck;
 * `triage-off`: the alert-triage agent off on this node; `unsold`: before paid credits launch (nothing sold, nothing of
 * camelRun's balances read yet), as `fresh` is too.
 */
export const opsMode = new URLSearchParams(window.location.search).get("mockOps");
/** Whether the mock's person is on the team (OPS_MCP_USERS). */
export const onTeam = opsMode === "team" || opsMode === "fail" || opsMode === "slow" || opsMode === "fresh" || opsMode === "old" || opsMode === "busy" || opsMode === "triage-off" || opsMode === "unsold";
const fresh = opsMode === "fresh";
const busy = opsMode === "busy";
/** Nothing sold yet: paid credits not launched. */
const unsold = opsMode === "unsold" || opsMode === "fresh";
/** `old`: a server from before the newest tools (cohorts, spend, reports, blockers, triage, actives, bot_cohorts, money, test_servers): they answer 404, as a half-done deploy's would. */
const old = opsMode === "old";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());
/** A fixed sequence of "random" numbers: the same page each time. */
function seeded(seed: number) {
  let value = seed;
  return () => {
    value = (value * 1_103_515_245 + 12_345) % 2_147_483_648;
    return value / 2_147_483_648;
  };
}

const NAMES = ["juno", "pixelfox", "marlowe", "ozzie", "kit", "sable", "tamsin", "quill", "bramble", "nico", "wren", "fable", "ivo", "lark", "mira", "rook", "sol", "tove"];
/** Their sign-up links' tags: the sales site's (camelai-salessite CAMEL_BOTS_REFS: where on camelai.com the link sits). */
const REFS = ["discord-page", "discord-page", "bot-page", null, "discord-page", "nav", null, "bot-page", "discord-page", null, "discord-page", "blog", null, "discord-page", "bot-page", null, "nav", "discord-page"];
/** Where each person came from (SIGNUP_SOURCE_SQL): their ref, else ChatGPT, Codex or direct. */
const NO_REF_SOURCES = ["chatgpt", "direct", "chatgpt", "codex", "chatgpt", "direct"];
const BOT_NAMES = ["dice", "quotes", "mod-helper", "trivia", "welcome", "pomodoro", "lfg", "polls", "reminders", "karma", "weather", "music-queue", "birthday", "starboard"];

/**
 * What the profiler might make of each made-up bot, by its name: its takes, used in turn (people name bots loosely),
 * so the published ones cover every category. The third "quotes" is the one that needs a look (spam), rare as in
 * production.
 */
type Take = Pick<OpsBotInsight, "category" | "tags" | "summary" | "features"> & { review?: string[] };
const TAKES: Record<string, Take[]> = {
  dice: [
    { category: "games", tags: [], summary: "Rolls dice and keeps a running score for each player", features: ["slash_commands", "database"] },
    { category: "economy", tags: [], summary: "Runs a coin casino with daily rewards and a shop", features: ["slash_commands", "database", "schedules"] },
  ],
  quotes: [
    { category: "community", tags: [], summary: "Saves funny messages and posts a random one on command", features: ["slash_commands", "reactions", "database"] },
    { category: "ai_chat", tags: ["anime"], summary: "Chats in character as a cheerful sidekick and remembers recent talks", features: ["ai_agents", "tools", "database"] },
    { category: "community", tags: [], summary: "Sends a quote to every member by direct message each hour", features: ["schedules", "members"], review: ["spam"] },
  ],
  "mod-helper": [{ category: "moderation", tags: [], summary: "Warns, times out and bans rule breakers and logs each action", features: ["slash_commands", "moderation", "history", "database"] }],
  trivia: [
    { category: "games", tags: ["anime"], summary: "Runs timed trivia rounds and keeps a weekly leaderboard", features: ["slash_commands", "ai", "database", "dynamic_schedules"] },
    { category: "games", tags: ["minecraft"], summary: "Asks block-game quiz questions and hands out points for right answers", features: ["slash_commands", "database"] },
  ],
  welcome: [{ category: "community", tags: [], summary: "Greets new members and hands out starter roles", features: ["members", "roles"] }],
  pomodoro: [
    { category: "utility", tags: ["school"], summary: "Runs focus timers and pings people when each break starts", features: ["slash_commands", "dynamic_schedules"] },
    { category: "staff", tags: [], summary: "Clocks staff in and out and totals their weekly shift hours", features: ["slash_commands", "modals", "roles", "database"] },
  ],
  lfg: [{ category: "roleplay", tags: ["police_rp"], summary: "Starts patrol sessions and gives out department roles", features: ["slash_commands", "roles", "channels", "database"] }],
  polls: [
    { category: "support", tags: [], summary: "Opens private help tickets and logs who closed them", features: ["slash_commands", "channels", "database"] },
    { category: "utility", tags: [], summary: "Creates button polls and posts the results when they close", features: ["slash_commands", "dynamic_schedules", "database"] },
  ],
  reminders: [{ category: "utility", tags: [], summary: "Reminds people of their tasks at the time they pick", features: ["slash_commands", "dynamic_schedules", "database"] }],
  karma: [{ category: "economy", tags: [], summary: "Gives points for helpful replies and shows a weekly top ten", features: ["reactions", "schedules", "database"] }],
  weather: [{ category: "utility", tags: [], summary: "Looks up the forecast for a city on command", features: ["slash_commands", "web_fetch"] }],
  "music-queue": [
    { category: "other", tags: ["music"], summary: "Keeps a shared song list and lets people vote to skip", features: ["slash_commands", "reactions", "database"] },
    { category: "games", tags: ["music"], summary: "Runs guess-the-song rounds and keeps score", features: ["slash_commands", "database"] },
  ],
  birthday: [{ category: "community", tags: [], summary: "Wishes members a happy birthday on their day", features: ["slash_commands", "schedules", "database"] }],
  starboard: [{ category: "community", tags: [], summary: "Reposts messages that get enough stars to a highlights channel", features: ["reactions", "history"] }],
};

/**
 * The published bots' insights: each bot's take; one released too lately to be profiled yet, one the provider refused
 * (twice), one whose latest run failed (its earlier insight kept, stale), and a few a release behind. Ordered as the tool orders them: needs a look, then the latest.
 */
function insightsOf(bots: OpsBot[], now: number): OpsBotInsights {
  const seen = new Map<string, number>();
  const rows = bots.filter((bot) => bot.live_version !== null).map((bot, index): OpsBotInsight => {
    const name = bot.name ?? "";
    const turn = seen.get(name) ?? 0;
    seen.set(name, turn + 1);
    const takes = TAKES[name] ?? [{ category: "other", tags: [], summary: null, features: [] }];
    // The team's test bot is still close to the template.
    const take: Take = bot.team ? { category: "starter", tags: [], summary: null, features: ["slash_commands"] } : takes[turn % takes.length];
    const live = bot.live_version!;
    const base = { id: bot.id, name: bot.name, owner: bot.owner, team: bot.team, live_version: live };
    if (index === 4) {
      return { ...base, profiled_version: null, stale: true, category: null, tags: [], summary: null, features: [], risk: null, risk_reasons: [], status: null, profiled_at: null };
    }
    const behind = index % 6 === 5 && live > 1 ? 1 : 0;
    const profiled = { ...base, profiled_version: live - behind, stale: behind > 0, features: take.features, profiled_at: iso(now - (index * 37 + 11) * 60_000) };
    if (index === 9 || (busy && !bot.team && index % 7 === 2)) return { ...profiled, category: null, tags: [], summary: null, risk: "review", risk_reasons: ["model_refused"], status: "refused" };
    // A busy week's: most of the rest flagged, for one reason or two.
    const flagged = busy && !bot.team && index % 7 !== 0 ? BUSY_REASONS[index % BUSY_REASONS.length] : null;
    if (flagged) return { ...profiled, category: take.category, tags: take.tags, summary: take.summary, risk: "review", risk_reasons: flagged, status: "done" };
    // A failed try keeps the insight before it, a version behind and stale, as the server keeps it.
    if (index === 13) {
      return { ...profiled, profiled_version: Math.max(live - 1, 1), stale: true, category: take.category, tags: take.tags, summary: take.summary, risk: take.review ? "review" : "none", risk_reasons: take.review ?? [], status: "failed" };
    }
    return { ...profiled, category: take.category, tags: take.tags, summary: take.summary, risk: take.review ? "review" : "none", risk_reasons: take.review ?? [], status: "done" };
  });
  rows.sort((a, b) => Number(b.risk === "review") - Number(a.risk === "review") || (b.profiled_at ?? "").localeCompare(a.profiled_at ?? ""));
  return { rows, summary: { month: new Date(now).toISOString().slice(0, 7), spent_usd: 0.3412, cap_usd: 20 } };
}

/** What a busy week's flagged bots are flagged for, in turn. */
const BUSY_REASONS = [["spam"], ["steals_logins"], ["scam", "spam"], ["mass_damage"], ["harassment"], ["fake_accounts"], ["adult"], ["hidden_instructions"], ["spam"], ["scam"]];

interface OpsData {
  users: OpsUser[];
  bots: OpsBot[];
  signups: OpsSignup[];
  hours: OpsHour[];
  days: OpsDay[];
  findings: OpsFinding[];
  health: OpsHealth;
  servers: OpsServer[];
  insights: OpsBotInsights;
  cohorts: OpsCohort[];
  reports: OpsReport[];
  actives: OpsActiveDay[];
  botCohorts: OpsBotCohort[];
}

type BuilderActivity = "builder_messages_total" | "builder_messages_7d" | "builder_messages_30d" | "first_builder_message_day" | "last_builder_message_day" | "active_days_30d";
/**
 * An account's camel-builder use beyond its last 14 days, worked out from those (no draws of `random`, so every other
 * row stays as it was): more before, the last 7 days about half, a last message within the week (else 40 days ago).
 */
function withActivity(user: Omit<OpsUser, BuilderActivity>, index: number, now: number): OpsUser {
  const recent = user.builder_turns_14d;
  const total = recent * 3 + (index % 5) * 11;
  const day = (at: number) => new Date(at).toISOString().slice(0, 10);
  return {
    ...user, builder_messages_total: total, builder_messages_7d: Math.floor(recent / 2), builder_messages_30d: Math.min(total, recent + (recent ? (index % 4) * 3 : 0)),
    first_builder_message_day: total && user.joined ? user.joined.slice(0, 10) : null,
    last_builder_message_day: recent ? day(now - (index % 6) * DAY) : total ? day(now - 40 * DAY) : null,
    active_days_30d: recent ? Math.min(30, Math.ceil(recent / 3) + (index % 3)) : 0,
  };
}

/**
 * Where each source's sign-ups are from, as [country, Discord locale], most common first; a spread for the map, Singapore
 * among them (too small for a shape: a dot).
 */
const PLACES: Record<string, Array<[string, string]>> = {
  "discord-page": [
    ["US", "en-US"], ["BR", "pt-BR"], ["US", "en-US"], ["GB", "en-GB"], ["DE", "de"], ["MX", "es-419"], ["US", "en-US"], ["FR", "fr"], ["PL", "pl"], ["CA", "en-US"], ["NL", "nl"],
    ["US", "en-US"], ["AU", "en-GB"],
  ],
  chatgpt: [["IN", "en-US"], ["US", "en-US"], ["BR", "pt-BR"], ["ID", "id"], ["IN", "en-GB"], ["VN", "vi"], ["SG", "en-US"], ["PH", "en-US"], ["NG", "en-GB"]],
  direct: [["US", "en-US"], ["RU", "ru"], ["TR", "tr"], ["US", "en-US"], ["ES", "es-ES"], ["JP", "ja"], ["KR", "ko"], ["SE", "sv-SE"]],
};
/**
 * A day's sign-ups from `source` by country and language (no draws of `random`, so every other row stays as it was):
 * recorded for the last 5 days only, and even then 1 in 6 unknown (Cloudflare didn't know, or never on the website).
 */
function placed(source: string, count: number, back: number): Pick<OpsSignup, "countries" | "country_unknown" | "locales" | "locale_unknown"> {
  if (back >= 5) return { countries: {}, country_unknown: count, locales: {}, locale_unknown: count };
  const list = PLACES[source] ?? PLACES.direct;
  const countries: Record<string, number> = {}, locales: Record<string, number> = {};
  let unknown = 0;
  for (let index = 0; index < count; index++) {
    if ((index + back + source.length) % 6 === 5) {
      unknown++;
      continue;
    }
    const [country, locale] = list[(back * 3 + index * 5) % list.length];
    countries[country] = (countries[country] ?? 0) + 1;
    locales[locale] = (locales[locale] ?? 0) + 1;
  }
  return { countries, country_unknown: unknown, locales, locale_unknown: unknown };
}

function build(now: number): OpsData {
  const random = seeded(7);
  const users: OpsUser[] = [];
  const bots: OpsBot[] = [];
  NAMES.forEach((name, index) => {
    const joined = now - (index * 4.3 + random() * 2) * DAY;
    const made = index % 5 === 3 ? 0 : 1 + Math.floor(random() * 2.4);
    const own: OpsUser["own_apps"] = index === 1 ? [{ name: "Pixel Bot", status: "ready" }] : index === 6 ? [{ name: "Tamsin's Helper", status: "needs_token" }] : index === 9 ? [{ name: "NicoBot", status: "ready" }, { name: "Nico Mod", status: "needs_token" }] : [];
    let events = 0, quiet = 0, failed = 0, untracked = 0, reached = 0, live = 0, versions = 0, last: number | null = null, firstLive: number | null = null;
    for (let b = 0; b < made; b++) {
      const published = index % 4 !== 2 || b > 0;
      const used = published && index % 3 !== 1;
      const botEvents = used ? Math.floor(20 + random() * (index < 4 ? 900 : 160)) : 0;
      // Sable's bots are broken: about one event in seven fails (the draw is still made, so the rows after stay as they were).
      const rate = used ? random() * 0.03 : 0;
      const botFailed = used ? Math.floor(botEvents * (index === 5 ? 0.15 : rate)) : 0;
      const people = used ? 1 + Math.floor(random() * 22) : 0;
      const lastEvent = used ? now - random() * 30 * HOUR : null;
      // Its week's messages and schedules from before what bots did was recorded (the hours below, past 4 days back).
      const botUntracked = used ? Math.floor(botEvents * (1 + (index % 3) / 2)) : published ? 30 + ((index * 37) % 90) : 0;
      // Of its uses, the ones it worked on without posting (an XP count, a log): every third bot is mostly that.
      const botQuiet = Math.floor(botEvents * ((index + b) % 3 === 0 ? 0.6 : 0.1));
      const created = joined + (0.1 + b) * HOUR;
      const liveVersion = published ? 1 + Math.floor(random() * 6) : null;
      bots.push({
        id: `bot_${name}_${b}`, name: BOT_NAMES[(index + b * 5) % BOT_NAMES.length], owner: name, owner_id: `u_${name}`, team: false, created: iso(created),
        live_version: liveVersion, published: published ? iso(created + 2 * HOUR) : null,
        runs_on: own[b] ? `own app: ${own[b].name}` : "shared camel app", servers: published ? 1 + Math.floor(random() * 3) : 0,
        events_7d: botEvents, quiet_7d: botQuiet, failed_7d: botFailed, untracked_7d: botUntracked, people_reached_7d: people, last_event: iso(lastEvent), paused: index === 12 && b === 0,
      });
      events += botEvents;
      quiet += botQuiet;
      failed += botFailed;
      untracked += botUntracked;
      reached += people;
      if (published) live++;
      if (lastEvent !== null) last = Math.max(last ?? 0, lastEvent);
      // Its versions are numbered from 1; the first went live minutes to hours after it was made (no draws: the rows stay).
      versions += liveVersion ?? 0;
      if (published) firstLive = Math.min(firstLive ?? Infinity, created + (12 + ((index * 53 + b * 31) % 300)) * 60_000);
    }
    users.push(withActivity({
      id: `u_${name}`, name, joined: iso(joined), ref: REFS[index], source: REFS[index] ?? NO_REF_SOURCES[index % NO_REF_SOURCES.length], team: false, last_signin: iso(joined + DAY), last_seen: iso(now - random() * 5 * DAY),
      bots: made, live_bots: live, events_7d: events, quiet_7d: quiet, failed_7d: failed, untracked_7d: untracked, people_reached_7d: reached, last_bot_event: iso(last), own_apps: own,
      dm_turns: Math.floor(random() * 4), builder_turns_14d: Math.floor(random() * 60), first_live_at: iso(firstLive), versions_published: versions,
    }, index, now));
  });
  // The team's own accounts and bots: off unless asked for.
  for (const [index, name] of ["Rowan", "camelBots reviewer"].entries()) {
    const id = index ? "pw_0123456789abcdef" : "200000000000000001";
    users.push(withActivity({
      id, name, joined: iso(now - (120 - index * 40) * DAY), ref: index ? "review" : null, source: index ? "review" : "direct", team: true, last_signin: iso(now - HOUR), last_seen: iso(now - HOUR),
      bots: 1 - index, live_bots: 1 - index, events_7d: index ? 0 : 1_240, quiet_7d: 0, failed_7d: index ? 0 : 3, untracked_7d: 0, people_reached_7d: index ? 0 : 4,
      last_bot_event: index ? null : iso(now - 20 * 60_000),
      own_apps: [], dm_turns: 0, builder_turns_14d: index ? 2 : 140, first_live_at: index ? null : iso(now - 100 * DAY), versions_published: index ? 0 : 12,
    }, index, now));
  }
  bots.push({
    id: "bot_teamtest", name: "team-test", owner: "Rowan", owner_id: "200000000000000001", team: true, created: iso(now - 100 * DAY), live_version: 12, published: iso(now - 3 * DAY),
    runs_on: "shared camel app", servers: 2, events_7d: 1_240, quiet_7d: 0, failed_7d: 3, untracked_7d: 0, people_reached_7d: 4, last_event: iso(now - 20 * 60_000), paused: false,
  });
  users.sort((a, b) => (b.joined ?? "").localeCompare(a.joined ?? ""));
  bots.sort((a, b) => (b.created ?? "").localeCompare(a.created ?? ""));

  // Sign-ups over 90 days, by source: a slow start, then the Discord page. Their servers are known for the last 7 days
  // (from the website: most of them): direct ones mostly manage no server and were in one with a camel bot; the Discord
  // page's mostly run one. Their countries and languages are recorded for the last 5 days, a few unknown even then.
  const signups: OpsSignup[] = [];
  const today = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  for (let back = 89; back >= 0; back--) {
    const day = new Date(today - back * DAY).toISOString().slice(0, 10);
    const lift = back < 30 ? 1 : 0.3;
    for (const [source, rate] of [["discord-page", 2.2], ["direct", 1.1], ["bot-page", 0.6], ["nav", 0.3]] as const) {
      const count = Math.floor(random() * rate * lift * 1.6);
      if (!count) continue;
      const known = back < 7 ? count - Math.floor(count / 4) : 0;
      const [manages, shares] = source === "direct" ? [0.3, 0.6] : [0.7, 0.1];
      signups.push({ day, source, count, manages_a_server: Math.round(known * manages), shares_a_server: Math.round(known * shares), unknown: count - known, ...placed(source, count, back) });
    }
    // ChatGPT and Codex (accounts made connecting camelBots there: no servers read), from the last 30 days; no draws, so
    // the other rows stay as they were.
    if (back < 30) for (const [source, count] of [["chatgpt", 1 + ((back * 7) % 4)], ["codex", back % 3 === 0 ? 1 : 0]] as const) {
      if (count) signups.push({ day, source, count, manages_a_server: 0, shares_a_server: 0, unknown: count, ...placed(source, count, back) });
    }
    // A few from the rest of camelai.com and elsewhere, the smallest sources (folded into "other"); no draws either.
    if (back < 30) for (const [source, count] of [["blog", back % 4 === 1 ? 1 : 0], ["home", back % 6 === 2 ? 1 : 0], ["pricing", back % 9 === 4 ? 1 : 0], ["app-directory", back % 7 === 3 ? 1 : 0]] as const) {
      if (count) signups.push({ day, source, count, manages_a_server: 0, shares_a_server: 0, unknown: count, ...placed(source, count, back) });
    }
  }

  // Bot events by hour over 90 days, outside bots and the team's: a daily rhythm, a failure spike, slow growth, and many
  // more messages heard than answered, some of those worked on quietly (saved, logged), and agents' AI work apart. Over
  // 4 days back, whether bots acted on messages and schedules wasn't recorded yet (untracked), as in the week after that
  // release.
  const hours: OpsHour[] = [];
  const top = Math.floor(now / HOUR) * HOUR;
  for (let back = 90 * 24 - 1; back >= 0; back--) {
    const hour = top - back * HOUR;
    const rhythm = 0.5 + 0.5 * Math.sin(((new Date(hour).getUTCHours() - 9) / 24) * 2 * Math.PI);
    const growth = 1 - (back / (90 * 24)) * 0.6;
    for (const [kind, rate, answered, worked] of [["command", 14, 1, 0], ["interaction", 8, 1, 0], ["message", 120, 0.22, 0.12], ["schedule", 6, 0.35, 0.4], ["agent", 3, 0, 0]] as const) {
      const ok = Math.floor(rate * growth * (kind === "schedule" ? 1 : 0.3 + rhythm) * (0.6 + random() * 0.8));
      const failed = back >= 30 && back < 33 && kind === "message" ? 9 + Math.floor(random() * 6) : random() < 0.08 ? 1 : 0;
      if (!ok && !failed) continue;
      const ai = kind === "agent" ? ok : 0;
      const untracked = !ai && answered < 1 && back >= 4 * 24 ? ok : 0;
      const used = untracked ? 0 : Math.round(ok * answered);
      // Of the rest, what bots worked on without posting: no draw of its own, so the rows stay as they were.
      const quiet = untracked ? 0 : Math.round((ok - used - ai) * worked);
      hours.push({ hour: iso(hour)!, kind, ok, failed, used, quiet, ai, heard: ok - used - quiet - ai - untracked, untracked, team: false });
    }
    if (back % 3 === 0) hours.push({ hour: iso(hour)!, kind: "command", ok: 6, failed: 0, used: 6, quiet: 0, ai: 0, heard: 0, untracked: 0, team: true });
  }

  // Growth over a year, outside the team: slow, then faster, and the Discord page from 30 days back; quieter weekends.
  // Its own draws, so the rows above stay as they were. Its last 90 days' bot events are the hours' above, by UTC day,
  // as the tools' are.
  const growth = seeded(11);
  const hourly = new Map<string, { events: number; quiet: number; failed: number; heard: number; ai: number; untracked: number }>();
  for (const row of hours) {
    if (row.team) continue;
    const day = row.hour.slice(0, 10);
    const sum = hourly.get(day) ?? { events: 0, quiet: 0, failed: 0, heard: 0, ai: 0, untracked: 0 };
    // Used: quiet use too, as the tool counts it.
    sum.events += (row.used ?? 0) + (row.quiet ?? 0);
    sum.quiet += row.quiet ?? 0;
    sum.untracked += row.untracked ?? 0;
    sum.failed += row.failed;
    sum.heard += row.heard ?? 0;
    sum.ai += row.ai ?? 0;
    hourly.set(day, sum);
  }
  const days: OpsDay[] = [];
  for (let back = 364; back >= 0; back--) {
    const at = today - back * DAY;
    const weekday = new Date(at).getUTCDay();
    const lift = (1 + (364 - back) / 90) * (back < 30 ? 2.5 : 1) * (weekday === 0 || weekday === 6 ? 0.7 : 1);
    const draw = (rate: number) => Math.floor(growth() * rate * lift);
    const builders = draw(3);
    const events = draw(500);
    const row: OpsDay = {
      day: new Date(at).toISOString().slice(0, 10), signups: draw(2.5), builders_active: builders, builder_messages: builders * (3 + draw(6)),
      active_users: builders + draw(5), bots_created: draw(1.6), bots_first_live: draw(1.1), versions_published: draw(4), bots_active: draw(5),
      events, failed_events: Math.floor(events * growth() * 0.05), people_reached: Math.floor(events / (4 + growth() * 6)), quiet: Math.floor(events / 8),
      heard: events * 3, ai: Math.floor(events / 20), untracked_events: 0,
    };
    const seen = hourly.get(row.day);
    days.push(seen ? { ...row, events: seen.events, failed_events: seen.failed, people_reached: Math.floor(seen.events / 5), quiet: seen.quiet, heard: seen.heard, ai: seen.ai,
      untracked_events: seen.untracked } : row);
  }

  const findings: OpsFinding[] = [
    { id: 41, check: "app_status", severity: "warn", class: "user_fault", summary: "2 own apps need a new token: Tamsin's Helper, Nico Mod", state: "open", opened_at: iso(now - 26 * HOUR), last_seen_at: iso(now - 4 * 60_000), resolved_at: null, emailed: false },
    { id: 40, check: "camelrun_spend", severity: "warn", class: "product_signal", summary: "camelRun spend is at 52% of this month's $1,000 cap", state: "open", opened_at: iso(now - 3 * DAY), last_seen_at: iso(now - 4 * 60_000), resolved_at: null, emailed: false },
    { id: 37, check: "http_5xx", severity: "warn", class: "platform_fault", summary: "API: 12 5xx responses in 10 min (top: /api/bots/:id)", state: "resolved", opened_at: iso(now - 32 * HOUR), last_seen_at: iso(now - 30 * HOUR), resolved_at: iso(now - 29 * HOUR), emailed: true },
  ];
  const health: OpsHealth = {
    rows: [
      { node: "node-a", live: true, bots: 14, sha: "d751562", started_at: iso(now - 9 * HOUR), gateway: "0" },
      { node: "node-b", live: true, bots: 13, sha: "d751562", started_at: iso(now - 9 * HOUR), gateway: null },
    ],
    summary: {
      open_findings: 2, camelrun_spent_usd: 521.4, camelrun_cap_usd: 1_000, guilds: 63, reachable_users: 4_210, privileged_review_at: 10_000, user_installs: 12, gateway_closed_24h: 1, gateway_stalled_24h: 0, gateway_fatal_24h: 0,
      last_deploy: { sha: "d751562", at: iso(now - 9 * HOUR) },
    },
  };

  // The servers the bots are in, one row each: mostly small personal ones, a few communities (one with three of our
  // apps), one the counts haven't reached yet.
  const SERVERS: Array<[name: string, apps: string[], members: number | null, locale: string | null, features: string[] | null, boost: number | null, ownerIsBuilder: boolean | null, bots: string[], team?: boolean]> = [
    ["Pixel Arcade", ["shared camel app", "own app: NicoBot", "own app: Pixel Bot"], 18_420, "en-US", ["COMMUNITY", "VERIFIED", "NEWS"], 3, false, ["dice", "pomodoro", "trivia"]],
    ["Clube do Livro", ["shared camel app"], 2_310, "pt-BR", ["COMMUNITY"], 1, false, ["quotes", "trivia"]],
    ["NicoBot Support", ["own app: NicoBot"], 640, "en-US", ["COMMUNITY"], 0, true, ["pomodoro"]],
    ["Lernen mit Freunden", ["shared camel app"], 85, "de", [], 0, false, ["reminders"]],
    ["juno's server", ["shared camel app"], 6, "en-US", [], 0, true, ["dice", "welcome"]],
    ["kit and friends", ["shared camel app"], 4, "en-GB", [], 0, true, ["polls"]],
    ["camel test server", ["shared camel app"], 3, "en-US", [], 0, true, ["team-test"], true],
    ["New server", ["shared camel app"], null, null, null, null, null, ["karma"]],
  ];
  const servers: OpsServer[] = SERVERS.map(([name, apps, members, locale, features, boost, ownerIsBuilder, names, team], index) => {
    const created = now - (400 + index * 97) * DAY;
    const guild = String(((BigInt(Math.floor(created)) - 1_420_070_400_000n) << 22n) + BigInt(index));
    const events = members === null ? 0 : Math.floor(random() * Math.min(members, 600) * 2);
    return {
      guild, name, apps, members, online: members === null ? null : Math.ceil(members * (0.08 + random() * 0.2)), locale,
      community: features && features.includes("COMMUNITY"), verified_or_partnered: features && (features.includes("VERIFIED") || features.includes("PARTNERED")),
      boost_tier: boost, created: iso(created), joined_at: members === null ? null : iso(now - (index * 11 + 3) * DAY), counted_at: members === null ? null : iso(now - 2 * HOUR),
      owner_is_builder: ownerIsBuilder, bots: names, events_7d: events, people_reached_7d: Math.min(events, Math.floor(1 + random() * 40)), team: team ?? false,
      // The server's own: chatty communities hear far more than they use; the last server none yet.
      used_7d: index === 5 ? 0 : Math.floor(events * 0.3), heard_7d: index === 5 ? 0 : Math.floor(events * (members !== null && members > 500 ? 3.2 : 0.9)),
    };
  });
  return { users, bots, signups, hours, days, findings, health, servers, insights: insightsOf(bots, now), cohorts: cohortsOf(now), reports: reportsOf(users, now), ...activesOf(now) };
}

type BlockerKind = "budget" | "tool_errors" | "turn_errors" | "refusals" | "reports";
/**
 * What blocked the mock's builders over the last 14 days, by person: what happened, how many hours back, and how many
 * times (a budget hit is each message camel-builder turned away). Kept as events, so every window is added up as the
 * tool adds it, by person and by UTC day. A busy week has many more.
 */
const STUCK: Array<[name: string, kind: BlockerKind, hoursBack: number, times?: number]> = [
  ["juno", "budget", 3, 9], ["juno", "budget", 27, 5], ["juno", "budget", 200, 4],
  ["pixelfox", "tool_errors", 22, 2], ["pixelfox", "turn_errors", 23], ["pixelfox", "tool_errors", 70],
  ["marlowe", "refusals", 5], ["marlowe", "refusals", 6],
  ["tamsin", "reports", 20], ["tamsin", "tool_errors", 21],
  ["nico", "budget", 50, 3],
  ["kit", "reports", 6], ["kit", "turn_errors", 7, 2],
  ["quill", "refusals", 98], ["quill", "tool_errors", 99],
  ["sol", "turn_errors", 130],
  // A week and more back: in the 14 days only.
  ["bramble", "budget", 240, 5], ["wren", "tool_errors", 216, 2], ["mira", "reports", 260],
  // The team's own: never in the tool's rows.
  ["Rowan", "budget", 2, 4], ["Rowan", "reports", 30],
];
const BUSY_STUCK: typeof STUCK = NAMES.flatMap((name, index): typeof STUCK => [
  [name, (["budget", "tool_errors", "refusals", "turn_errors"] as const)[index % 4], 4 + index * 7, 1 + (index % 3)],
  [name, (["refusals", "budget", "turn_errors", "tool_errors"] as const)[index % 4], 30 + index * 5, 1 + (index % 2)],
]);
/** When Discord last refused the token of an own app that needs a new one (hours back): Tamsin's opened the watcher's finding. */
const REFUSED_HOURS: Record<string, number> = { "Tamsin's Helper": 26, "Nico Mod": 75 };

/** The tool's answer for the last `days` UTC days (today's so far the last), outside people only, latest first. */
function blockersOf(from: OpsData, days: number, now: number): OpsBlockers {
  const today = Math.floor(now / DAY) * DAY;
  const first = today - (days - 1) * DAY;
  const byName = new Map(from.users.map((user) => [user.name, user]));
  const people = new Map<string, OpsBlocker>();
  const person = (user: OpsUser) => {
    const found = people.get(user.id) ?? {
      id: user.id, name: user.name, budget: 0, budget_days: 0, tool_errors: 0, turn_errors: 0, refusals: 0, reports: 0, apps_need_token: 0, apps_turned_off: 0, last_at: null, app_refused_at: null,
    };
    people.set(user.id, found);
    return found;
  };
  const list: OpsBlockerDay[] = Array.from({ length: days }, (_, index) => ({
    day: new Date(first + index * DAY).toISOString().slice(0, 10), people: 0, budget: 0, tool_errors: 0, turn_errors: 0, refusals: 0, reports: 0,
  }));
  const who = list.map(() => new Set<string>());
  const budgetDays = new Map<string, Set<number>>();
  for (const [name, kind, hoursBack, times = 1] of [...STUCK, ...(busy ? BUSY_STUCK : [])]) {
    const user = byName.get(name);
    const at = now - hoursBack * HOUR;
    if (!user || user.team || at < first) continue;
    const entry = person(user);
    entry[kind] += times;
    if (!entry.last_at || entry.last_at < iso(at)!) entry.last_at = iso(at);
    const index = Math.floor((at - first) / DAY);
    list[index][kind] += times;
    who[index].add(user.id);
    if (kind === "budget") budgetDays.set(user.id, (budgetDays.get(user.id) ?? new Set()).add(index));
  }
  for (const [id, set] of budgetDays) people.get(id)!.budget_days = set.size;
  for (const user of from.users) {
    if (user.team) continue;
    for (const app of user.own_apps) {
      if (app.status !== "needs_token" && app.status !== "disabled") continue;
      const entry = person(user);
      if (app.status === "needs_token") entry.apps_need_token++;
      else entry.apps_turned_off++;
      const refused = REFUSED_HOURS[app.name] === undefined ? null : iso(now - REFUSED_HOURS[app.name] * HOUR);
      if (refused && (!entry.app_refused_at || entry.app_refused_at < refused)) entry.app_refused_at = refused;
    }
  }
  list.forEach((day, index) => (day.people = who[index].size));
  const rows = [...people.values()].sort((a, b) =>
    (b.last_at ?? "").localeCompare(a.last_at ?? "") || (b.app_refused_at ?? "").localeCompare(a.app_refused_at ?? "") || a.name.localeCompare(b.name));
  const failing = failingOf(from.bots, now);
  return { rows, days: list, bots: failing.bots, bots_below: failing.below };
}

/** Each failing bot's most common failure, in turn: why it failed, and its error's first line. */
const FAILURES: Array<[reason: string, error: string]> = [
  ["code", "TypeError: Cannot read properties of undefined (reading 'roles')"], ["wall", "Time limit exceeded: the event took over 10000 ms"],
  ["code", "DiscordAPIError[50013]: Missing Permissions"], ["memory", "Memory limit exceeded: the handler used over 128 MB of heap"],
];
/**
 * Outside bots with a failed event this week, most failed first: all their events (used, failed and, but for the first,
 * what they only heard), and their most common failure. Those failing a lot (5 failures, a tenth of their events), and
 * how many others failed.
 */
function failingOf(bots: OpsBot[], now: number): { bots: OpsFailingBot[]; below: number } {
  const all = bots
    .filter((bot) => !bot.team && bot.failed_7d > 0)
    .sort((a, b) => b.failed_7d - a.failed_7d || a.id.localeCompare(b.id))
    .map((bot, index) => {
      const [reason, error] = FAILURES[index % FAILURES.length];
      return {
        id: bot.id, name: bot.name, owner: bot.owner, owner_id: bot.owner_id, events: bot.events_7d + bot.failed_7d + (index ? Math.floor(bot.events_7d / 2) : 0), failed: bot.failed_7d,
        last_failed_at: iso(now - (index * 5 + 1) * HOUR), reason, reason_failed: Math.max(1, Math.ceil(bot.failed_7d * 0.8)), error,
      };
    });
  const broken = all.filter((bot) => bot.failed >= 5 && bot.failed / bot.events >= 0.1);
  return { bots: broken.slice(0, 50), below: all.length - broken.length };
}

/** camel-builder's issue reports, newest first, as the tool answers them: who, what kind, its one line, whether emailed, the team's replies. */
function reportsOf(users: OpsUser[], now: number): OpsReport[] {
  const byName = new Map(users.map((user) => [user.name, user]));
  const REPORTS: Array<[name: string, hoursBack: number, kind: string, summary: string, replies: number]> = [
    ["kit", 6, "bug", "A command in their bot fails with an error in one server but works in another", 0],
    ["tamsin", 20, "bug", "Discord refuses the bot token for their own app right after they paste a new one", 1],
    ["Rowan", 30, "feedback", "Testing the report flow from the team's account", 0],
    ["mira", 260, "feedback", "Wants a way to copy a bot into a second server with its settings", 1],
  ];
  return REPORTS.map(([name, hoursBack, kind, summary, replies], index) => {
    const user = byName.get(name)!;
    return { id: `rpt_mock${String(index).padStart(8, "0")}`, at: iso(now - hoursBack * HOUR), kind, user_id: user.id, user_name: user.name, summary, emailed: hoursBack > 10, replies };
  });
}

/** events_hourly's rows for `range`: the hours', or summed by UTC day (the last `days`, today's included). */
function eventsIn(hours: OpsHour[], range: OpsRange): OpsHour[] {
  if (range.by === "hour") return hours.filter((row) => Date.parse(row.hour) > Date.now() - range.hours * HOUR);
  const first = Math.floor(Date.now() / DAY) * DAY - (range.days - 1) * DAY;
  const days = new Map<string, OpsHour>();
  for (const row of hours) {
    const day = Math.floor(Date.parse(row.hour) / DAY) * DAY;
    if (day < first) continue;
    const key = `${day} ${row.kind} ${row.team}`;
    const sum = days.get(key) ?? { hour: iso(day)!, kind: row.kind, ok: 0, failed: 0, used: 0, quiet: 0, ai: 0, heard: 0, untracked: 0, team: row.team };
    for (const field of ["ok", "failed", "used", "quiet", "ai", "heard", "untracked"] as const) sum[field] = (sum[field] ?? 0) + (row[field] ?? 0);
    days.set(key, sum);
  }
  return [...days.values()];
}

/** Monday (UTC) of the week `at` is in, ms. */
const mondayOf = (at: number) => {
  const day = Math.floor(at / DAY) * DAY;
  return day - ((new Date(day).getUTCDay() + 6) % 7) * DAY;
};

/**
 * Twelve weeks of sign-up cohorts, growing, and fewer coming back each week since (about half the first week after).
 * Worked out as the tool does: each member's weeks count from their own sign-up day, a week no member has reached has
 * no row, and one not over for every member isn't complete. Its own draws, so the rows above stay as they were.
 */
function cohortsOf(now: number): OpsCohort[] {
  const draw = seeded(23);
  const today = Math.floor(now / DAY) * DAY;
  const thisWeek = mondayOf(now);
  const rows: OpsCohort[] = [];
  for (let back = 11; back >= 0; back--) {
    const monday = thisWeek - back * 7 * DAY;
    // Members' sign-up days, Monday to Sunday, none after today.
    const size = Math.floor(6 + (11 - back) * 2.2 + draw() * 6);
    const signups = Array.from({ length: size }, (_, index) => monday + (index % 7) * DAY).filter((day) => day <= today);
    if (!signups.length) continue;
    const last = Math.max(...signups);
    for (let week = 0; week <= 11; week++) {
      const reached = signups.filter((day) => day + week * 7 * DAY <= today).length;
      if (!reached) break;
      const rate = week === 0 ? 0.97 : Math.max(0.08, 0.5 * 0.8 ** (week - 1) + (draw() - 0.5) * 0.08);
      rows.push({ cohort: new Date(monday).toISOString().slice(0, 10), size: signups.length, week, reached, active: Math.round(reached * rate), complete: last + (week + 1) * 7 * DAY <= today });
    }
  }
  return rows;
}

/** How many UTC days of who did what `activesOf` makes up: the 90 the tool can answer, their 30-day windows and some before. */
const ACTIVE_HISTORY = 200;

/**
 * Who was active, made up one builder and one bot at a time and then counted as `actives` and `bot_cohorts` count it,
 * so their figures add up as the server's do (new + returning + back is the 7 days' count; lost was in the 7 days before
 * and not in these). Builders: more join each day (more still from 30 days back, with the Discord page), most keen at
 * first and fading, some coming back for a few days after a gap; quieter weekends. Bots: more go live each day; about
 * one in eight is never used, a third stay in use and the rest fade within weeks. Today is still going: only its share
 * so far. Bot cells from before what bots did was recorded (4 days back, as the hours above) are minimums. Its own
 * draws, so the rows above stay as they were.
 */
function activesOf(now: number): { actives: OpsActiveDay[]; botCohorts: OpsBotCohort[] } {
  const draw = seeded(41);
  const today = Math.floor(now / DAY) * DAY;
  const first = today - (ACTIVE_HISTORY - 1) * DAY;
  const last = ACTIVE_HISTORY - 1;
  const sofar = Math.max(0.05, (now - today) / DAY);
  const quiet = (index: number) => ([0, 6].includes(new Date(first + index * DAY).getUTCDay()) ? 0.75 : 1);
  const builderDays = Array.from({ length: ACTIVE_HISTORY }, () => new Set<number>());
  const botDays = Array.from({ length: ACTIVE_HISTORY }, () => new Set<number>());
  /** Days on which one made-up builder or bot was active, from `start`: always that day, then `odds(age)` (or a burst after a gap). */
  const live = (days: Array<Set<number>>, id: number, start: number, odds: (age: number) => number, firstDay = true) => {
    let burst = 0;
    for (let index = start; index <= last; index++) {
      const age = index - start;
      let chance = odds(age);
      if (burst > 0) { burst--; chance = Math.max(chance, 0.5); } else if (chance < 0.05 && draw() < 0.012) burst = 2 + Math.floor(draw() * 3);
      const share = index === last ? sofar : 1;
      if ((age === 0 && firstDay) || draw() < chance * quiet(index) * share) days[index].add(id);
    }
  };
  // Builders: about one a day at first, four or five a day lately.
  let builder = 0;
  for (let index = 0; index <= last; index++) {
    const joins = Math.floor((0.4 + (index / last) * 2.2) * (last - index < 30 ? 1.8 : 1) * (0.5 + draw()) * (index === last ? sofar : 1) + draw() * 0.6);
    for (let join = 0; join < joins; join++) {
      const keen = 0.15 + draw() * 0.55, fade = 0.88 + draw() * 0.1;
      live(builderDays, builder++, index, (age) => keen * fade ** age);
    }
  }
  // Bots: when each went live (its day), so the grid can group them.
  const wentLive: number[] = [];
  for (let index = 0; index <= last; index++) {
    const count = Math.floor((0.3 + (index / last) * 1.6) * (last - index < 30 ? 1.6 : 1) * (0.5 + draw()) * (index === last ? sofar : 1) + draw() * 0.5);
    for (let made = 0; made < count; made++) {
      const id = wentLive.push(index) - 1;
      const kind = draw();
      if (kind < 0.12) continue;
      const odds = kind < 0.45 ? (age: number) => 0.55 * 0.996 ** age : (age: number) => 0.75 * 0.84 ** age;
      // Not every bot is used the day it goes live.
      live(botDays, id, index, odds, draw() < 0.7);
    }
  }

  const ever = (days: Array<Set<number>>) => {
    const firstSeen = new Map<number, number>();
    days.forEach((ids, index) => ids.forEach((id) => firstSeen.has(id) || firstSeen.set(id, index)));
    return firstSeen;
  };
  const within = (days: Array<Set<number>>, end: number, length: number) => {
    const ids = new Set<number>();
    for (let index = Math.max(0, end - length + 1); index <= end; index++) days[index].forEach((id) => ids.add(id));
    return ids;
  };
  const figures = (days: Array<Set<number>>, firstSeen: Map<number, number>, index: number) => {
    const week = within(days, index, 7), before = within(days, index - 7, 7);
    let fresh = 0, returning = 0, back = 0;
    for (const id of week) {
      if (firstSeen.get(id)! > index - 7) fresh++;
      else if (before.has(id)) returning++;
      else back++;
    }
    return { day: days[index].size, week: week.size, month: within(days, index, 30).size, fresh, returning, back, lost: [...before].filter((id) => !week.has(id)).length };
  };
  const firstBuilder = ever(builderDays), firstBot = ever(botDays);
  const actives: OpsActiveDay[] = [];
  for (let index = ACTIVE_HISTORY - 90; index <= last; index++) {
    const b = figures(builderDays, firstBuilder, index), t = figures(botDays, firstBot, index);
    actives.push({
      day: new Date(first + index * DAY).toISOString().slice(0, 10),
      builders: b.day, builders_7d: b.week, builders_30d: b.month, builders_new: b.fresh, builders_returning: b.returning, builders_back: b.back, builders_lost: b.lost,
      bots: t.day, bots_7d: t.week, bots_30d: t.month, bots_new: t.fresh, bots_returning: t.returning, bots_back: t.back, bots_lost: t.lost,
    });
  }

  // The grid: bots by the Monday of the week they went live, the last 12 weeks; each week since counts from a bot's own day.
  const tracked = Math.floor((today - 4 * DAY - first) / DAY);
  const botCohorts: OpsBotCohort[] = [];
  const thisWeek = mondayOf(now);
  for (let back = 11; back >= 0; back--) {
    const monday = Math.floor((thisWeek - back * 7 * DAY - first) / DAY);
    const members = wentLive.map((day, id) => ({ day, id })).filter((bot) => bot.day >= monday && bot.day < monday + 7);
    if (!members.length) continue;
    const latest = Math.max(...members.map((bot) => bot.day));
    for (let week = 0; week <= 11; week++) {
      const reached = members.filter((bot) => bot.day + week * 7 <= last);
      if (!reached.length) break;
      const active = reached.filter((bot) => {
        for (let index = bot.day + week * 7; index < bot.day + week * 7 + 7 && index <= last; index++) if (botDays[index].has(bot.id)) return true;
        return false;
      }).length;
      botCohorts.push({
        cohort: new Date(first + monday * DAY).toISOString().slice(0, 10), size: members.length, week, reached: reached.length, active,
        complete: latest + (week + 1) * 7 <= last, minimum: Math.min(...members.map((bot) => bot.day)) + week * 7 < tracked,
      });
    }
  }
  return { actives, botCohorts };
}

/**
 * 90 days of what AI cost, per person, bot and day, for the `spend` tool: each builder's camel-builder on the days they
 * built (test runs a share of it), each used bot's own AI, the team's, the profiler's last two days (this month's
 * $0.3412), and camelRun's meter past all of that (test servers that share it). Scaled so this month's days come to
 * the health figure's camelRun spend. Nine days back, our records come to 12 cents more than the meter (a reply that
 * ran past midnight). Its own draws, so the rows above stay as they were.
 */
interface SpendLedger {
  days: string[];
  builder: Map<string, number[]>;
  previews: Map<string, number[]>;
  bots: Map<string, number[]>;
  profiler: number[];
  meter: number[];
}
const SPEND_DAYS = 90;
const cents = (usd: number) => Math.round(usd * 1e4) / 1e4;

function spendLedger(from: OpsData, now: number): SpendLedger {
  const draw = seeded(31);
  const today = Math.floor(now / DAY) * DAY;
  const days = Array.from({ length: SPEND_DAYS }, (_, index) => new Date(today - (SPEND_DAYS - 1 - index) * DAY).toISOString().slice(0, 10));
  const builder = new Map<string, number[]>(), previews = new Map<string, number[]>(), bots = new Map<string, number[]>();
  for (const [index, user] of from.users.entries()) {
    if (!user.builder_turns_14d) continue;
    const joined = Math.floor(Date.parse(user.joined ?? "") / DAY) * DAY;
    const scale = user.team ? 1.4 : 0.3 + (index % 5) * 0.35;
    const spent = days.map((day, at) => {
      const roll = draw();
      return Date.parse(day) >= joined && roll > 0.45 ? cents(scale * roll * (0.6 + at / SPEND_DAYS)) : 0;
    });
    builder.set(user.id, spent);
    previews.set(user.id, spent.map((usd) => cents(usd * 0.12)));
  }
  for (const bot of from.bots) {
    if (!bot.events_7d || bot.live_version === null) continue;
    const made = Math.floor(Date.parse(bot.created ?? "") / DAY) * DAY;
    const perDay = Math.min(0.9, (bot.events_7d / 7) * 0.004);
    bots.set(bot.id, days.map((day) => (Date.parse(day) >= made ? cents(perDay * (0.5 + draw())) : 0)));
  }
  const profiler = days.map((_, at) => (at === SPEND_DAYS - 2 ? 0.25 : at === SPEND_DAYS - 1 ? 0.0912 : 0));
  const sum = (map: Map<string, number[]>, at: number) => [...map.values()].reduce((total, values) => total + values[at], 0);
  const counted = (at: number) => sum(builder, at) + sum(previews, at) + sum(bots, at) + profiler[at];
  const meter = days.map((_, at) => (at === SPEND_DAYS - 10 ? counted(at) - 0.12 : counted(at) * (1.08 + draw() * 0.1) + 0.4 + draw() * 0.3));
  // This month's days come to the health figure: everything scaled alike, so no day's parts pass its total.
  const month = new Date(now).toISOString().slice(0, 7);
  const monthly = days.reduce((total, day, at) => total + (day.startsWith(month) ? meter[at] : 0), 0);
  const scale = (from.health.summary.camelrun_spent_usd ?? monthly) / Math.max(monthly, 0.01);
  for (const map of [builder, previews, bots]) for (const [key, values] of map) map.set(key, values.map((usd) => cents(usd * scale)));
  return { days, builder, previews, bots, profiler, meter: meter.map((usd) => cents(usd * scale)) };
}

/** The `spend` tool's answer for the last `count` days, the team's counted in or apart, as src/ops/spend.ts works it out. */
function spendOf(from: OpsData, ledger: SpendLedger, count: number, team: boolean, now: number): OpsSpend {
  const start = SPEND_DAYS - count;
  const teamOf = new Map(from.users.map((user) => [user.id, user.team]));
  const botOf = new Map(from.bots.map((bot) => [bot.id, bot]));
  const owners = new Map(from.users.map((user) => [user.id, user]));
  const today = ledger.days.at(-1)!;
  // Just after the release: the meter not read yet, camel-builder read from today only, its history not rebuilt yet.
  const readFrom = fresh ? today : ledger.days[SPEND_DAYS - 4];
  const rows: OpsSpendDay[] = ledger.days.slice(start).map((day, offset) => {
    const at = start + offset;
    const parts = { builder_usd: 0, previews_usd: 0, bots_usd: 0, team_usd: 0 };
    for (const [id, values] of ledger.builder) {
      const usd = fresh && day < readFrom ? 0 : values[at];
      if (teamOf.get(id) && !team) parts.team_usd += usd + ledger.previews.get(id)![at];
      else { parts.builder_usd += usd; parts.previews_usd += ledger.previews.get(id)![at]; }
    }
    for (const [id, values] of ledger.bots) {
      if (botOf.get(id)?.team && !team) parts.team_usd += values[at];
      else parts.bots_usd += values[at];
    }
    const counted = parts.builder_usd + parts.previews_usd + parts.bots_usd + parts.team_usd + ledger.profiler[at];
    const total = fresh ? null : ledger.meter[at];
    return {
      day, camelrun_usd: total, builder_usd: cents(parts.builder_usd), previews_usd: cents(parts.previews_usd), bots_usd: cents(parts.bots_usd), profiler_usd: ledger.profiler[at],
      team_usd: cents(parts.team_usd), other_usd: total === null ? null : cents(Math.max(0, total - counted)), over_usd: total === null ? 0 : cents(Math.max(0, counted - total)),
    };
  });
  const window = (values: number[]) => values.slice(start).reduce((total, usd) => total + usd, 0);
  const people = [...owners.values()]
    .filter((user) => team || !user.team)
    .map((user) => {
      const builder = ledger.builder.get(user.id), previews = ledger.previews.get(user.id);
      const theirs = [...ledger.bots].filter(([id]) => botOf.get(id)?.owner_id === user.id).reduce((total, [, values]) => total + window(values), 0);
      const own = builder ? window(fresh ? builder.map((usd, at) => (ledger.days[at] < readFrom ? 0 : usd)) : builder) : 0;
      const tried = previews ? window(previews) : 0;
      return { id: user.id, name: user.name, team: user.team, builder_usd: cents(own), previews_usd: cents(tried), bots_usd: cents(theirs), total_usd: cents(own + tried + theirs) };
    })
    .filter((person) => person.total_usd > 0)
    .sort((a, b) => b.total_usd - a.total_usd)
    .slice(0, 25);
  const bots = [...ledger.bots]
    .map(([id, values]) => ({ bot: botOf.get(id)!, usd: cents(window(values)), days: values.slice(start).filter((usd) => usd > 0).length }))
    .filter((entry) => entry.usd > 0 && (team || !entry.bot.team))
    .sort((a, b) => b.usd - a.usd)
    .slice(0, 25)
    .map(({ bot, usd, days }) => ({ id: bot.id, name: bot.name, owner: bot.owner, owner_id: bot.owner_id, team: bot.team, deleted: false, usd, days }));
  const sum = (pick: (row: OpsSpendDay) => number | null | undefined) => cents(rows.reduce((total, row) => total + (pick(row) ?? 0), 0));
  const spent = from.health.summary.camelrun_spent_usd;
  const cap = from.health.summary.camelrun_cap_usd;
  const recent = fresh ? [] : ledger.meter.slice(SPEND_DAYS - 8, SPEND_DAYS - 1);
  const monthStart = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1);
  const monthEnd = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth() + 1, 1);
  const rate = recent.length ? recent.reduce((total, usd) => total + usd, 0) / recent.length : spent !== null ? spent / Math.max((now - monthStart) / DAY, 1 / 24) : null;
  const daysLeft = (monthEnd - now) / DAY;
  const builders = people.filter((person) => person.builder_usd > 0 && !person.team).length + (team ? people.filter((person) => person.team && person.builder_usd > 0).length : 0);
  const used = from.bots.filter((bot) => bot.events_7d > 0 && (team || !bot.team)).length;
  const windowed = {
    days: count, camelrun_usd: sum((row) => row.camelrun_usd), camelrun_days: rows.filter((row) => row.camelrun_usd !== null).length, builder_usd: sum((row) => row.builder_usd),
    previews_usd: sum((row) => row.previews_usd), bots_usd: sum((row) => row.bots_usd), profiler_usd: sum((row) => row.profiler_usd), team_usd: sum((row) => row.team_usd),
    other_usd: sum((row) => row.other_usd), over_usd: sum((row) => row.over_usd),
  };
  return {
    rows, people, bots,
    summary: {
      month: new Date(now).toISOString().slice(0, 7), team_included: team, month_spent_usd: spent, cap_usd: cap, cap_share: spent !== null && cap ? spent / cap : null,
      daily_rate_usd: rate === null ? null : cents(rate), rate_days: recent.length, days_left: Math.round(daysLeft * 100) / 100,
      projected_month_usd: spent !== null && rate !== null ? cents(spent + rate * daysLeft) : null, window: windowed,
      active_builders: builders, per_active_builder_usd: builders ? cents((windowed.builder_usd + windowed.previews_usd) / builders) : null,
      bots_used: used, per_bot_used_usd: used ? cents(windowed.bots_usd / used) : null,
      camelrun_known_from: fresh ? null : "2025-10-13", builder_read_from: readFrom, builder_rebuilt_from: fresh ? null : ledger.days[0],
      builder_rebuilt: fresh ? "not_started" : "done",
    },
  };
}

/** What we keep of a sale after Discord's cut (src/ops/money.ts KEEP_SHARE), and what a charged credit costs us (cost +75%). */
const KEEP = 0.79;
const COST_OF_CHARGED = 1 / 1.75;
const PRICES = { pack500: 4.99, pack1000: 9.99, pack2500: 24.99, plan: 9.99 } as const;
/** Paid credits went on sale this many days ago. */
const LAUNCHED = 40;

/**
 * The `money` tool's answer for the last `count` days, as src/ops/money.ts works it out: paid credits on sale since 40
 * days ago (3 test purchases that day), a few packs and plans a day, more as the weeks go, plans renewing from day 30,
 * two refunds (one with credits already spent), invite grants and AI spent from balances. The AI bill is the spend tool's meter.
 * `unsold`: none of it, and camelRun's balances not read yet.
 */
function moneyOf(ledger: SpendLedger, count: number): OpsMoney {
  const draw = seeded(47);
  const start = SPEND_DAYS - count;
  const launch = SPEND_DAYS - LAUNCHED;
  const starts: number[] = [];
  let held = 0;
  let inviteCredits = 0;
  const all: OpsMoneyDay[] = ledger.days.map((day, at) => {
    const empty: OpsMoneyDay = {
      day, pack500: 0, pack1000: 0, pack2500: 0, plan_new: 0, plan_renewed: 0, gross_usd: 0, refunds: 0, refunds_usd: 0, kept_usd: 0, buyers: 0, first_buyers: 0,
      plans_ended: 0, credits_clawed_back: 0, credits_unrecovered: 0, credits_expired: 0, made_with_credits: 0, paid_credits: null, builder_paid_credits: null,
      paid_cost_usd: null, ai_bill_usd: fresh ? null : ledger.meter[at], held_credits: null, owed_credits: null, tests: 0, team: 0,
    };
    if (unsold || at < launch) return empty;
    const week = (at - launch) / 7;
    const pick = (most: number) => Math.floor(draw() * (most + week * 0.3));
    const row = { ...empty, pack500: pick(2.5), pack1000: pick(1.4), pack2500: draw() > 0.92 ? 1 : 0, plan_new: pick(1.6) };
    row.plan_renewed = starts[at - 30] ?? 0;
    starts[at] = row.plan_new;
    if (at === launch) row.tests = 3;
    // The team bought camelBot Plus for itself (Discord charges the app's team $0): not a sale.
    if (at === launch + 1) row.team = 1;
    if (at === launch + 9 || at === SPEND_DAYS - 3) {
      row.refunds = 1;
      row.refunds_usd = at === launch + 9 ? PRICES.pack1000 : PRICES.plan;
      row.credits_clawed_back = at === launch + 9 ? 640 : TIER_LIMITS.plus.monthlyCredits;
      row.credits_unrecovered = at === launch + 9 ? 360 : 0;
    }
    row.plans_ended = at > launch + 30 && draw() > 0.7 ? 1 : 0;
    row.credits_expired = row.plan_renewed * Math.round(draw() * 300);
    row.gross_usd = cents(row.pack500 * PRICES.pack500 + row.pack1000 * PRICES.pack1000 + row.pack2500 * PRICES.pack2500 + (row.plan_new + row.plan_renewed) * PRICES.plan);
    row.kept_usd = Math.round((row.gross_usd - row.refunds_usd) * KEEP * 100) / 100;
    row.buyers = row.pack500 + row.pack1000 + row.pack2500 + row.plan_new - (draw() > 0.7 ? 1 : 0);
    row.buyers = Math.max(row.buyers, 0);
    row.first_buyers = Math.round(row.buyers * (0.8 - week * 0.08));
    row.made_with_credits = draw() > 0.5 ? 100 * (1 + Math.floor(draw() * 2)) : 0;
    const invited = (at - launch) % 3 === 0 ? 2 * REFERRAL_CREDITS : 0;
    if (at >= start) inviteCredits += invited;
    const granted = invited + row.pack500 * 500 + row.pack1000 * 1050 + row.pack2500 * 2650 + (row.plan_new + row.plan_renewed) * TIER_LIMITS.plus.monthlyCredits;
    // Credits pay for a part of the day's AI bill, growing as more people hold them (at cost +75%: 175 credits a dollar).
    const spent = Math.min(held + granted, Math.round(ledger.meter[at] * (0.12 + Math.min(0.25, week * 0.04) + draw() * 0.08) * 17_500) / 100);
    held = Math.max(0, held + granted - spent - row.credits_clawed_back - row.credits_expired - row.made_with_credits);
    row.paid_credits = spent;
    row.builder_paid_credits = Math.round(spent * 0.3 * 100) / 100;
    row.paid_cost_usd = Math.round((spent / 100) * COST_OF_CHARGED * 100) / 100;
    row.held_credits = Math.round(held);
    row.owed_credits = at >= launch + 9 && at < launch + 15 ? 360 : 0;
    return row;
  });
  const rows = all.slice(start);
  const sum = (pick: (row: OpsMoneyDay) => number | null) => rows.reduce((total, row) => total + (pick(row) ?? 0), 0);
  const sold = !unsold;
  const sales = { pack500: sum((row) => row.pack500), pack1000: sum((row) => row.pack1000), pack2500: sum((row) => row.pack2500), plan_new: sum((row) => row.plan_new), plan_renewed: sum((row) => row.plan_renewed) };
  const paidCredits = Math.round(sum((row) => row.paid_credits) * 100) / 100;
  const paidCost = Math.round(sum((row) => row.paid_cost_usd) * 100) / 100;
  const paidFrom = sold ? ledger.days[launch] : null;
  const keptUsd = Math.round(sum((row) => row.kept_usd) * 100) / 100;
  const billed = rows.filter((row) => row.ai_bill_usd !== null);
  const bill = cents(billed.reduce((total, row) => total + (row.ai_bill_usd ?? 0), 0));
  const last = all.at(-1)!;
  const buyers = Math.round(sum((row) => row.buyers) * 0.8);
  const active = 412;
  return {
    rows,
    summary: {
      days: count, keep_share: KEEP, markup_bps: 7500, gpt_multiplier: 1, first_sale_at: sold ? `${ledger.days[launch]}T17:12:00.000Z` : null,
      gross_usd: Math.round(sum((row) => row.gross_usd) * 100) / 100, kept_usd: keptUsd, sales,
      refunds: sum((row) => row.refunds), refunds_usd: Math.round(sum((row) => row.refunds_usd) * 100) / 100,
      credits_clawed_back: sum((row) => row.credits_clawed_back), credits_unrecovered: sum((row) => row.credits_unrecovered),
      buyers, first_buyers: Math.round(sum((row) => row.first_buyers) * 0.9), active_builders: active, active_buyers: Math.round(buyers * 0.6),
      buyer_share: active ? Math.round(buyers * 0.6) / active : null,
      plans: sold ? { active: 22, cancelling: 3, new: sales.plan_new, renewed: sales.plan_renewed, ended: sum((row) => row.plans_ended) } : { active: 0, cancelling: 0, new: 0, renewed: 0, ended: 0 },
      paid: {
        read_from: paidFrom, credits: paidCredits, builder_credits: Math.round(sum((row) => row.builder_paid_credits) * 100) / 100, cost_usd: paidCost,
        margin_usd: paidFrom === null ? null : Math.round((keptUsd - paidCost) * 100) / 100, invite_credits: inviteCredits, earned_credits: 470,
        credits_expired: sum((row) => row.credits_expired), made_with_credits: sum((row) => row.made_with_credits),
      },
      ai_bill: { known_from: fresh ? null : ledger.days[0], days: billed.length, usd: Math.round(bill * 100) / 100, unpaid_usd: Math.round(Math.max(0, bill - paidCost) * 100) / 100 },
      held: sold ? { credits: last.held_credits ?? 0, people: 61, cost_usd: Math.round(((last.held_credits ?? 0) / 100) * COST_OF_CHARGED * 100) / 100, owed_credits: 0, owing_people: 0, read_at: new Date(Date.now() - 3 * 60_000).toISOString() } : null,
      made_with: sold ? { plan_people: 19, plan_bots: 41, paid_bots: 7 } : { plan_people: 0, plan_bots: 0, paid_bots: 0 },
      funnel: sold ? { days: 14, within_days: 7, ran_out: 148, builder: 97, bots: 63, buttons: 51, bought: 17, paywall: { shown: 110, clicked: 32, invited: 19, bought: 12, by_trigger: [{ trigger: "out", shown: 130, buy: 38, invite: 23 }], by_device: [], by_product: [] } } : { days: 14, within_days: 7, ran_out: 0, builder: 0, bots: 0, buttons: 0, bought: 0, paywall: { shown: 0, clicked: 0, invited: 0, bought: 0, by_trigger: [], by_device: [], by_product: [] } },
      tests: sum((row) => row.tests), team: sum((row) => row.team ?? 0),
      processing: { events_waiting: 0, events_failing: 0, unconsumed: 0, skus_wrong_at: null },
    },
  };
}

let data: OpsData | null = null;
const rows = () => (data ??= build(Date.now()));
let ledger: SpendLedger | null = null;

/**
 * Test channels that copy a server (`test_servers`) over the last `days` UTC days (30 at most): people trying their
 * bots in a copy, a few more each day, about a third of those who test themselves; most copies worked out from the one
 * server a bot is in; a failed copy now and then; and camel-builder's question and the web picker a few times a day.
 * Over a window, owners and bots are fewer than the days' added up, as the same people come back.
 */
function testServersOf(days: number, now: number): OpsTestServers {
  const random = seeded(650);
  const today = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  const span = 30;
  type Count = OpsTestServers["totals"][string];
  const counts: Array<{ day: string; kind: string } & Count> = [];
  const people: OpsTestServers["people"]["rows"] = [];
  const round = (value: number) => Math.max(0, Math.round(value));
  for (let index = 0; index < span; index++) {
    const day = new Date(today - (span - 1 - index) * DAY).toISOString().slice(0, 10);
    // Today is still going: about half a day's.
    const part = index === span - 1 ? 0.5 : 1;
    const ran = round((24 + random() * 10 + index * 0.35) * part);
    const onCopy = round(ran * (0.2 + index * 0.006 + random() * 0.06));
    const onMadeUp = round(ran - onCopy + ran * 0.04);
    people.push({ day, on_copy: onCopy, on_made_up: onMadeUp, ran });
    const add = (kind: string, person: number, builder: number, owners: number, bots = owners) => {
      const n = round(person) + round(builder);
      if (n) counts.push({ day, kind, n, person: round(person), builder: round(builder), owners: Math.max(1, round(Math.min(owners, n))), bots: Math.max(1, round(Math.min(bots, n))) });
    };
    const pickedShare = 0.24 + random() * 0.08;
    add("run_copy_picked", onCopy * 4 * pickedShare, onCopy * 9 * pickedShare, onCopy * pickedShare * 1.2, onCopy * pickedShare * 1.4);
    add("run_copy_auto", onCopy * 4 * (1 - pickedShare), onCopy * 9 * (1 - pickedShare), onCopy * (1 - pickedShare), onCopy * (1 - pickedShare) * 1.3);
    add("run_made_up", onMadeUp * 3.6, onMadeUp * 8, onMadeUp, onMadeUp * 1.2);
    add("run_gone", random() < 0.55 ? 1 + random() * 2 : 0, random() < 0.4 ? 1 + random() * 3 : 0, 1);
    add("run_failed", random() < 0.3 ? 1 : 0, random() < 0.25 ? 1 + random() * 2 : 0, 1);
    add("run_not_manager", random() < 0.2 ? 1 : 0, random() < 0.15 ? 2 : 0, 1);
    add("caught_missing_channel", onCopy * 0.3 * random(), onCopy * 0.9 * random(), onCopy * 0.2, onCopy * 0.25);
    add("caught_plain_channel", onCopy * 0.4 * random(), onCopy * 1.4 * random(), onCopy * 0.3, onCopy * 0.35);
    add("caught_role_refused", onCopy * 0.2 * random(), onCopy * 0.5 * random(), onCopy * 0.12, onCopy * 0.14);
    add("read_test_server", 0, onCopy * (1.6 + random()), onCopy * 0.8, onCopy);
    const shown = round((3 + random() * 4 + index * 0.08) * part);
    const server = round(shown * (0.35 + random() * 0.15)), another = round(shown * 0.15 * random() * 2), many = round(shown * 0.18 * random() * 1.6);
    const notNow = round(Math.min(shown - server - another - many, shown * 0.12 * random() * 2));
    add("card_shown", 0, shown, shown);
    add("card_server", 0, server, server);
    add("card_another", 0, another, another);
    add("card_another_picked", 0, another * (0.5 + random() * 0.3), another);
    add("card_many", 0, many, many);
    add("card_not_now", 0, notNow, notNow);
    const opened = round((4 + random() * 4 + index * 0.1) * part);
    add("picker_opened", 0, opened, opened * 0.85, opened * 0.9);
    add("picker_server", 0, opened * (0.35 + random() * 0.15), opened * 0.35);
    add("picker_made_up", 0, opened * 0.08 * random() * 2, 1);
    add("picker_add_clicked", 0, opened * (0.2 + random() * 0.15), opened * 0.2);
  }
  const first = new Date(today - (days - 1) * DAY).toISOString().slice(0, 10);
  const rows = counts.filter((row) => row.day >= first);
  const shown = people.filter((row) => row.day >= first);
  // Over a week about half the days' owners are different people; over a month about a third.
  const repeat = days <= 7 ? 0.55 : 0.34;
  const totals: OpsTestServers["totals"] = {};
  for (const row of rows) {
    const total = (totals[row.kind] ??= { n: 0, person: 0, builder: 0, owners: 0, bots: 0 });
    total.n += row.n;
    total.person += row.person;
    total.builder += row.builder;
    total.owners += row.owners;
    total.bots += row.bots;
  }
  for (const total of Object.values(totals)) {
    total.owners = Math.max(1, Math.min(total.n, Math.round(total.owners * repeat)));
    total.bots = Math.max(1, Math.min(total.n, Math.round(total.bots * repeat * 1.1)));
  }
  const sum = (key: "on_copy" | "on_made_up" | "ran") => Math.round(shown.reduce((all, row) => all + row[key], 0) * repeat);
  return { rows, totals, people: { rows: shown.filter((row) => row.ran), totals: { on_copy: sum("on_copy"), on_made_up: sum("on_made_up"), ran: sum("ran") } } };
}

export function mockOps(latency: () => Promise<unknown>, state?: MockState): Api["ops"] {
  const answer = async <T>(read: (from: OpsData) => T): Promise<T> => {
    await latency();
    if (opsMode === "slow") await new Promise((resolve) => setTimeout(resolve, 2_500));
    if (!onTeam) throw new ApiError(403, "not_team", "camelBots operations is for the camelBots team only");
    if (opsMode === "fail") throw new ApiError(500, "internal", "Something went wrong");
    return structuredClone(read(rows()));
  };
  const since = (at: string, ms: number) => Date.parse(at) > Date.now() - ms;
  return {
    creators: () => answer(() => state ? state.opsCreators ??= mockOpsCreators() : mockOpsCreators()),
    users: () => answer((from) => from.users),
    bots: () => answer((from) => from.bots),
    signupsDaily: (days) => answer((from) => from.signups.filter((row) => since(`${row.day}T23:59:59Z`, days * DAY))),
    eventsHourly: (range) => answer((from) => eventsIn(from.hours, range)),
    findings: () => answer((from) => from.findings),
    health: () => answer((from) => from.health),
    daily: (days) => answer((from) => from.days.slice(-days)),
    servers: () => answer((from) => (fresh
      ? from.servers.map((server) => ({ ...server, members: null, online: null, locale: null, counted_at: null, owner_is_builder: null, community: null, used_7d: 0, heard_7d: 0 }))
      : from.servers)),
    spend: (days, team) => answer((from) => {
      if (old) throw new ApiError(404, "not_found", "No spend");
      return spendOf(from, (ledger ??= spendLedger(from, Date.now())), Math.min(SPEND_DAYS, days), team, Date.now());
    }),
    money: (days) => answer((from) => {
      if (old) throw new ApiError(404, "not_found", "No money");
      return moneyOf((ledger ??= spendLedger(from, Date.now())), Math.min(SPEND_DAYS, days));
    }),
    cohorts: (weeks) => answer((from) => {
      if (old) throw new ApiError(404, "not_found", "No cohorts");
      const first = new Date(mondayOf(Date.now()) - (weeks - 1) * 7 * DAY).toISOString().slice(0, 10);
      return fresh ? [] : from.cohorts.filter((row) => row.cohort >= first && row.week < weeks);
    }),
    actives: (days) => answer((from) => {
      if (old) throw new ApiError(404, "not_found", "No actives");
      return from.actives.slice(-days);
    }),
    botCohorts: (weeks) => answer((from) => {
      if (old) throw new ApiError(404, "not_found", "No bot_cohorts");
      const first = new Date(mondayOf(Date.now()) - (weeks - 1) * 7 * DAY).toISOString().slice(0, 10);
      return fresh ? [] : from.botCohorts.filter((row) => row.cohort >= first && row.week < weeks);
    }),
    reports: (days) => answer((from) => {
      if (old) throw new ApiError(404, "not_found", "No reports");
      return from.reports.filter((report) => since(report.at!, days * DAY));
    }),
    blockers: (days) => answer((from) => {
      if (old) throw new ApiError(404, "not_found", "No blockers");
      return blockersOf(from, Math.min(14, days), Date.now());
    }),
    blockerDays: (days) => answer((from) => {
      if (old) throw new ApiError(404, "not_found", "No blockers");
      return blockersOf(from, Math.min(14, days), Date.now()).days;
    }),
    triage: () => answer((from) => {
      if (old) throw new ApiError(404, "not_found", "No triage");
      if (opsMode === "triage-off") {
        return { summary: { mode: "off_on_this_node", note: "The alert-triage agent is off on this node (it needs TRIAGE=on and its GitHub App's credentials: docs/operations/triage-agent.md)" }, rows: [], others: [] };
      }
      return triageOf(from.bots, fresh, Date.now());
    }),
    triageProblem: (key) => answer((from) => {
      if (old || opsMode === "triage-off") throw new ApiError(404, old ? "not_found" : "triage_off", "No triage");
      const found = triageProblemOf(key, from, fresh, Date.now());
      if (!found) throw new ApiError(404, "not_found", `No triage problem or issue ${key}`);
      return found;
    }),
    testServers: (days) => answer(() => {
      if (old) throw new ApiError(404, "not_found", "No test_servers");
      if (fresh) return { rows: [], totals: {}, people: { rows: [], totals: { on_copy: 0, on_made_up: 0, ran: 0 } } };
      return testServersOf(Math.min(30, days), Date.now());
    }),
    botInsights: (filter = {}) => answer((from) => {
      const rows = fresh
        ? from.insights.rows.map((row): OpsBotInsight => ({ ...row, profiled_version: null, stale: true, category: null, tags: [], summary: null, features: [], risk: null, risk_reasons: [], status: null, profiled_at: null }))
        : from.insights.rows;
      return {
        summary: { ...from.insights.summary, ...(fresh ? { spent_usd: 0 } : {}) },
        rows: rows.filter((row) => (!filter.category || row.category === filter.category) && (!filter.risk || row.risk === filter.risk)),
      };
    }),
  };
}
