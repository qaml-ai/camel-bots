import type { Api } from "../contract";
import { ApiError, type OpsBot, type OpsFinding, type OpsHealth, type OpsHour, type OpsModels, type OpsSignup, type OpsUser } from "../types";

/**
 * The team's dashboard in mock mode: made-up rows shaped as /ops/mcp's tools answer them, the same on every load (so
 * screenshots and tests see the same page). The mock's person is on the team only with `?mockOps=team` (this page
 * load); without, they aren't (403), as most people aren't. `fail`: on the team, but every tool fails; `slow`: they
 * take a few seconds.
 */
export const opsMode = new URLSearchParams(window.location.search).get("mockOps");
/** Whether the mock's person is on the team (OPS_MCP_USERS). */
export const onTeam = opsMode === "team" || opsMode === "fail" || opsMode === "slow";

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
const REFS = ["discord-page", "discord-page", "reddit", null, "discord-page", "x", null, "reddit", "discord-page", null, "discord-page", "producthunt", null, "discord-page", "reddit", null, "x", "discord-page"];
const BOT_NAMES = ["dice", "quotes", "mod-helper", "trivia", "welcome", "pomodoro", "lfg", "polls", "reminders", "karma", "weather", "music-queue", "birthday", "starboard"];

interface OpsData {
  users: OpsUser[];
  bots: OpsBot[];
  signups: OpsSignup[];
  hours: OpsHour[];
  findings: OpsFinding[];
  health: OpsHealth;
  models: OpsModels;
}

function build(now: number): OpsData {
  const random = seeded(7);
  const users: OpsUser[] = [];
  const bots: OpsBot[] = [];
  NAMES.forEach((name, index) => {
    const joined = now - (index * 4.3 + random() * 2) * DAY;
    const made = index % 5 === 3 ? 0 : 1 + Math.floor(random() * 2.4);
    const own: OpsUser["own_apps"] = index === 1 ? [{ name: "Pixel Bot", status: "ready" }] : index === 6 ? [{ name: "Tamsin's Helper", status: "needs_token" }] : index === 9 ? [{ name: "NicoBot", status: "ready" }, { name: "Nico Mod", status: "needs_token" }] : [];
    let events = 0, failed = 0, reached = 0, live = 0, last: number | null = null;
    for (let b = 0; b < made; b++) {
      const published = index % 4 !== 2 || b > 0;
      const used = published && index % 3 !== 1;
      const botEvents = used ? Math.floor(20 + random() * (index < 4 ? 900 : 160)) : 0;
      const botFailed = used ? Math.floor(botEvents * (index === 4 ? 0.12 : random() * 0.03)) : 0;
      const people = used ? 1 + Math.floor(random() * 22) : 0;
      const lastEvent = used ? now - random() * 30 * HOUR : null;
      const created = joined + (0.1 + b) * HOUR;
      bots.push({
        id: `bot_${name}_${b}`, name: BOT_NAMES[(index + b * 5) % BOT_NAMES.length], owner: name, owner_id: `u_${name}`, team: false, created: iso(created),
        live_version: published ? 1 + Math.floor(random() * 6) : null, published: published ? iso(created + 2 * HOUR) : null,
        runs_on: own[b] ? `own app: ${own[b].name}` : "shared camel app", servers: published ? 1 + Math.floor(random() * 3) : 0,
        events_7d: botEvents, failed_7d: botFailed, people_reached_7d: people, last_event: iso(lastEvent), paused: index === 12 && b === 0,
      });
      events += botEvents;
      failed += botFailed;
      reached += people;
      if (published) live++;
      if (lastEvent !== null) last = Math.max(last ?? 0, lastEvent);
    }
    users.push({
      id: `u_${name}`, name, joined: iso(joined), ref: REFS[index], team: false, last_signin: iso(joined + DAY), last_seen: iso(now - random() * 5 * DAY),
      bots: made, live_bots: live, events_7d: events, failed_7d: failed, people_reached_7d: reached, last_bot_event: iso(last), own_apps: own,
      dm_turns: Math.floor(random() * 4), builder_turns_14d: Math.floor(random() * 60),
    });
  });
  // The team's own accounts and bots: off unless asked for.
  for (const [index, name] of ["Rowan", "camelBots reviewer"].entries()) {
    const id = index ? "pw_0123456789abcdef" : "200000000000000001";
    users.push({
      id, name, joined: iso(now - (120 - index * 40) * DAY), ref: index ? "review" : null, team: true, last_signin: iso(now - HOUR), last_seen: iso(now - HOUR),
      bots: 1 - index, live_bots: 1 - index, events_7d: index ? 0 : 1_240, failed_7d: index ? 0 : 3, people_reached_7d: index ? 0 : 4, last_bot_event: index ? null : iso(now - 20 * 60_000),
      own_apps: [], dm_turns: 0, builder_turns_14d: index ? 2 : 140,
    });
  }
  bots.push({
    id: "bot_teamtest", name: "team-test", owner: "Rowan", owner_id: "200000000000000001", team: true, created: iso(now - 100 * DAY), live_version: 12, published: iso(now - 3 * DAY),
    runs_on: "shared camel app", servers: 2, events_7d: 1_240, failed_7d: 3, people_reached_7d: 4, last_event: iso(now - 20 * 60_000), paused: false,
  });
  users.sort((a, b) => (b.joined ?? "").localeCompare(a.joined ?? ""));
  bots.sort((a, b) => (b.created ?? "").localeCompare(a.created ?? ""));

  // Sign-ups over 90 days, by source: a slow start, then the Discord page.
  const signups: OpsSignup[] = [];
  const today = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  for (let back = 89; back >= 0; back--) {
    const day = new Date(today - back * DAY).toISOString().slice(0, 10);
    const lift = back < 30 ? 1 : 0.3;
    for (const [source, rate] of [["discord-page", 2.2], ["direct", 1.1], ["reddit", 0.6], ["x", 0.3]] as const) {
      const count = Math.floor(random() * rate * lift * 1.6);
      if (count) signups.push({ day, source, count });
    }
  }

  // Bot events by hour over the last week, outside bots and the team's, a daily rhythm and a failure spike.
  const hours: OpsHour[] = [];
  const top = Math.floor(now / HOUR) * HOUR;
  for (let back = 167; back >= 0; back--) {
    const hour = top - back * HOUR;
    const rhythm = 0.5 + 0.5 * Math.sin(((new Date(hour).getUTCHours() - 9) / 24) * 2 * Math.PI);
    for (const kind of ["command", "message", "schedule"]) {
      const ok = Math.floor((kind === "message" ? 30 : kind === "command" ? 14 : 3) * (0.3 + rhythm) * (0.6 + random() * 0.8));
      const failed = back >= 30 && back < 33 && kind === "message" ? 9 + Math.floor(random() * 6) : random() < 0.08 ? 1 : 0;
      if (ok || failed) hours.push({ hour: iso(hour)!, kind, ok, failed, team: false });
    }
    if (back % 3 === 0) hours.push({ hour: iso(hour)!, kind: "command", ok: 6, failed: 0, team: true });
  }

  const findings: OpsFinding[] = [
    { id: 41, check: "own_app_needs_token", severity: "warn", summary: "2 own apps need a new token: Tamsin's Helper, Nico Mod", state: "open", opened_at: iso(now - 26 * HOUR), last_seen_at: iso(now - 4 * 60_000), resolved_at: null, emailed: true },
    { id: 40, check: "camelrun_spend", severity: "warn", summary: "camelRun spend is at 52% of this month's $1,000 cap", state: "open", opened_at: iso(now - 3 * DAY), last_seen_at: iso(now - 4 * 60_000), resolved_at: null, emailed: true },
    { id: 37, check: "bot_failures", severity: "critical", summary: "Bot trivia: 38 of 140 events failed in an hour", state: "resolved", opened_at: iso(now - 32 * HOUR), last_seen_at: iso(now - 30 * HOUR), resolved_at: iso(now - 29 * HOUR), emailed: true },
  ];
  const health: OpsHealth = {
    rows: [
      { node: "node-a", live: true, bots: 14, sha: "d751562", started_at: iso(now - 9 * HOUR), gateway: "0" },
      { node: "node-b", live: true, bots: 13, sha: "d751562", started_at: iso(now - 9 * HOUR), gateway: null },
    ],
    summary: {
      open_findings: 2, camelrun_spent_usd: 521.4, camelrun_cap_usd: 1_000, guilds: 63, gateway_closed_24h: 1, gateway_stalled_24h: 0, gateway_fatal_24h: 0,
      last_deploy: { sha: "d751562", at: iso(now - 9 * HOUR) },
    },
  };
  const served = (profile: string, position: number | null, model: string, calls24h: number, health: string | null = "ok") => ({
    profile, position, model, health, cooling_until: null, reason: null, calls_1h: Math.round(calls24h / 24), calls_24h: calls24h,
    fallback_24h: profile === "bots-fast" ? 3 : 0, last_served: calls24h ? iso(now - 4 * 60_000) : null,
  });
  const models: OpsModels = {
    rows: [
      { ...served("bots-fast", 1, "anthropic/claude-haiku-5-5", 412), health: "cooling", cooling_until: iso(now + 2 * 60_000), reason: "rate limited (429)" },
      served("bots-fast", 2, "openrouter/anthropic/claude-haiku-5.5", 3),
      served("bots-fast", 3, "amazon-bedrock/global.anthropic.claude-haiku-5-5", 0),
      served("bots-agent", 1, "anthropic/claude-sonnet-5-5", 188),
      served("bots-agent", 2, "openrouter/anthropic/claude-sonnet-5.5", 0),
      served("bots-agent", 3, "amazon-bedrock/global.anthropic.claude-sonnet-5-5", 0),
    ],
    summary: { supported: true, read_at: iso(now - 3 * 60_000), source: "camelrun", kinds: { ai: "bots-fast", agent: "bots-agent" } },
  };
  return { users, bots, signups, hours, findings, health, models };
}

let data: OpsData | null = null;
const rows = () => (data ??= build(Date.now()));

export function mockOps(latency: () => Promise<unknown>): Api["ops"] {
  const answer = async <T>(read: (from: OpsData) => T): Promise<T> => {
    await latency();
    if (opsMode === "slow") await new Promise((resolve) => setTimeout(resolve, 2_500));
    if (!onTeam) throw new ApiError(403, "not_team", "camelBots operations is for the camelBots team only");
    if (opsMode === "fail") throw new ApiError(500, "internal", "Something went wrong");
    return structuredClone(read(rows()));
  };
  const since = (at: string, ms: number) => Date.parse(at) > Date.now() - ms;
  return {
    users: () => answer((from) => from.users),
    bots: () => answer((from) => from.bots),
    signupsDaily: (days) => answer((from) => from.signups.filter((row) => since(`${row.day}T23:59:59Z`, days * DAY))),
    eventsHourly: (hours) => answer((from) => from.hours.filter((row) => since(row.hour, hours * HOUR))),
    findings: () => answer((from) => from.findings),
    health: () => answer((from) => from.health),
    models: () => answer((from) => from.models),
  };
}
